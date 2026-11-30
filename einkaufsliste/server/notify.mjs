/* Calendar reminders for the Einkaufsliste app.

   Runs every hour (GitHub Actions, see .github/workflows/einkaufsliste-erinnerungen.yml)
   and sends, in Berlin time:
     - from 18:00: "Morgen: …" for tomorrow's entries
     - from 07:00: "Heute: …" for today's entries
   Each of the two goes out at most once a day, also when a run starts late.

   Needs FIREBASE_SERVICE_ACCOUNT (the JSON key of the project's Firebase Admin
   service account). The Web Push keys are created on the first run and kept in
   Firestore under serverState/, which no app user can read.

   The Actions log is public: it gets counts only, never titles or addresses.

   Flags: --test   send a test message to every registered device now
          --dry-run  print the messages instead of sending (needs NOTIFY_NOW for a fixed time) */

import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import webpush from 'web-push';
import { occursOn, addDays } from '../core.js';

const HOUSEHOLD = 'households/main';
const APP_URL = 'https://maltematthiesenai-del.github.io/public-apis/einkaufsliste/';
const TZ = 'Europe/Berlin';
const MORNING_HOUR = 7;
const EVENING_HOUR = 18;

const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const TEST = args.has('--test');

function init() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (process.env.FIRESTORE_EMULATOR_HOST) {
    initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'demo-einkauf' });
    return true;
  }
  if (!raw || !raw.trim()) {
    // Not set up yet: say so in the log without failing every hour.
    console.log('::warning::Das Secret FIREBASE_SERVICE_ACCOUNT fehlt. Erinnerungen sind noch nicht eingerichtet (siehe einkaufsliste/README.md).');
    return false;
  }
  let account;
  try { account = JSON.parse(raw); } catch (e) {
    console.log('::error::FIREBASE_SERVICE_ACCOUNT ist kein gültiges JSON. Bitte den Inhalt der heruntergeladenen Schlüsseldatei vollständig einfügen.');
    process.exitCode = 1;
    return false;
  }
  initializeApp({ credential: cert(account), projectId: account.project_id });
  return true;
}

// Local date and hour in Berlin, independent of the runner's time zone.
function berlinNow() {
  const now = process.env.NOTIFY_NOW ? new Date(process.env.NOTIFY_NOW) : new Date();
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'
  }).formatToParts(now).map((p) => [p.type, p.value]));
  return { date: parts.year + '-' + parts.month + '-' + parts.day, hour: Number(parts.hour) };
}

async function vapidKeys(db) {
  const ref = db.doc('serverState/vapid');
  const snap = await ref.get();
  let keys = snap.exists ? snap.data() : null;
  if (!keys || !keys.publicKey || !keys.privateKey) {
    keys = webpush.generateVAPIDKeys();
    await ref.set({ ...keys, createdAt: Date.now() });
    console.log('Neue Web-Push-Schlüssel erzeugt.');
  }
  // The app reads the public key here to register devices.
  const pub = db.doc(HOUSEHOLD + '/config/push');
  const cur = await pub.get();
  if (!cur.exists || cur.data().publicKey !== keys.publicKey) await pub.set({ publicKey: keys.publicKey, updatedAt: Date.now() });
  webpush.setVapidDetails(APP_URL, keys.publicKey, keys.privateKey);
  return keys;
}

const docs = (snap) => snap.docs.map((d) => ({ id: d.id, ...d.data() }));

// Everyone who still belongs to the household: removing a person deletes their members entry.
async function loadPeople(db) {
  const members = docs(await db.collection(HOUSEHOLD + '/members').get());
  return Promise.all(members.map(async (m) => {
    const base = HOUSEHOLD + '/private/' + m.id;
    const [devices, events] = await Promise.all([
      db.collection(base + '/devices').get().then(docs),
      db.collection(base + '/events').get().then(docs)
    ]);
    return { uid: m.id, devices, events };
  }));
}

function lineFor(ev, lists, items) {
  let line = ev.title + (ev.time ? ' (' + ev.time + ')' : '');
  if (ev.kind === 'einkauf' && ev.listId && lists[ev.listId]) {
    const open = items.filter((i) => i.listId === ev.listId && !i.done).length;
    line += ' · ' + lists[ev.listId].name + (open ? ', ' + open + ' offen' : '');
  }
  return line;
}

function message(kind, day, evs, lists, items) {
  const label = kind === 'heute' ? 'Heute' : 'Morgen';
  const sorted = evs.slice().sort((a, b) => (a.time || '99').localeCompare(b.time || '99') || a.title.localeCompare(b.title, 'de'));
  return {
    title: label + ': ' + (sorted.length === 1 ? sorted[0].title : sorted.length + ' Termine'),
    body: sorted.map((ev) => lineFor(ev, lists, items)).join('\n'),
    tag: 'erinnerung-' + kind + '-' + day,
    url: APP_URL + '#kalender'
  };
}

async function send(db, uid, device, payload, ttl, stats) {
  if (DRY) { console.log(JSON.stringify({ uid, device: device.id, ...payload })); stats.sent++; return; }
  try {
    await webpush.sendNotification({ endpoint: device.endpoint, keys: device.keys }, JSON.stringify(payload), { TTL: ttl, urgency: 'normal' });
    stats.sent++;
  } catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) {
      // The phone dropped this registration (app removed, permission revoked).
      await db.doc(HOUSEHOLD + '/private/' + uid + '/devices/' + device.id).delete();
      stats.removed++;
    } else {
      stats.failed++;
      console.log('Senden fehlgeschlagen: HTTP ' + (e.statusCode || '?'));
    }
  }
}

async function main() {
  if (!init()) return;
  const db = getFirestore();
  await vapidKeys(db);
  const now = berlinNow();
  const stats = { sent: 0, removed: 0, failed: 0 };

  if (TEST) {
    const people = await loadPeople(db);
    for (const p of people) {
      for (const d of p.devices) {
        await send(db, p.uid, d, { title: 'Einkaufszettel', body: 'Erinnerungen funktionieren auf diesem Gerät.', tag: 'test', url: APP_URL + '#kalender' }, 3600, stats);
      }
    }
    console.log(`Test: ${stats.sent} gesendet, ${stats.removed} veraltete Geräte entfernt, ${stats.failed} fehlgeschlagen.`);
    return;
  }

  const jobs = [];
  if (now.hour >= MORNING_HOUR) jobs.push({ kind: 'heute', day: now.date, key: now.date + '-heute', ttl: 10 * 3600 });
  if (now.hour >= EVENING_HOUR) jobs.push({ kind: 'morgen', day: addDays(now.date, 1), key: now.date + '-morgen', ttl: 12 * 3600 });
  const due = [];
  for (const job of jobs) {
    if (DRY || !(await db.doc('serverState/sent-' + job.key).get()).exists) due.push(job);
  }
  if (!due.length) { console.log(`Berlin ${now.date} ${now.hour} Uhr: nichts fällig.`); return; }

  const [people, sharedEvents, lists, items] = await Promise.all([
    loadPeople(db),
    db.collection(HOUSEHOLD + '/events').get().then(docs),
    db.collection(HOUSEHOLD + '/lists').get().then(docs),
    db.collection(HOUSEHOLD + '/items').get().then(docs)
  ]);
  const listById = Object.fromEntries(lists.map((l) => [l.id, l]));

  for (const job of due) {
    let people_n = 0;
    for (const p of people) {
      if (!p.devices.length) continue;
      const evs = sharedEvents.concat(p.events)
        .filter((ev) => ev.remind !== false && occursOn(ev, job.day) && !(ev.done && ev.done[job.day]));
      if (!evs.length) continue;
      people_n++;
      const payload = message(job.kind, job.day, evs, listById, items);
      for (const d of p.devices) await send(db, p.uid, d, payload, job.ttl, stats);
    }
    if (!DRY) await db.doc('serverState/sent-' + job.key).set({ at: Date.now(), people: people_n });
    console.log(`${job.kind === 'heute' ? 'Heute' : 'Morgen'} (${job.day}): ${people_n} Person(en) erinnert.`);
  }
  console.log(`Gesendet: ${stats.sent}, veraltete Geräte entfernt: ${stats.removed}, fehlgeschlagen: ${stats.failed}.`);
  if (stats.failed) process.exitCode = 1;
}

main().catch((e) => {
  console.log('::error::Erinnerungen abgebrochen: ' + (e && e.code ? e.code : '') + ' ' + (e && e.message ? e.message.split('\n')[0] : e));
  process.exitCode = 1;
});
