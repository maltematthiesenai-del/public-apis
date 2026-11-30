/* Einkaufszettel — UI and actions. Data lives in Firestore (see store.js);
   both phones subscribe to the same household and see changes live. */

import { firebaseConfig, adminEmailHash } from './config.js';
import { createStore } from './store.js';
import {
  MARKETS, OFFER_MARKETS, CATS, CAT_BY_ID, DEFAULT_ORDER, UNITS,
  euro, esc, fold, slug, today, fmtDay, ago, parseNum, fmtQty, cap, mk,
  parseEntry, guessCat, prepOffer, offersFor as matchOffers, activeOffers as liveOffers,
  addDays, KIND_BY_ID, WEEKDAYS_SHORT, parseIso, isoOf, isoWeekday, occursOn, occurrences, describeRepeat
} from './core.js';

// Shown under Einstellungen → App; bump together with CACHE in sw.js.
const APP_VERSION = '2026-11-30.2';
const OFFER_MODEL = 'claude-opus-5-5';
const PERSON_COLORS = ['#0B7A5C', '#B5527A', '#3D6FD8', '#C26A1B', '#7A55C7', '#1F8A9E'];

const S = {
  store: null, me: null, started: false,
  canWrite: true, isAdmin: false, live: false, pending: false, loaded: false,
  access: { emails: [] },
  shared: { lists: [], items: [], events: [] }, priv: { lists: [], items: [], events: [] },
  lists: [], items: [], events: [], cal: { month: today().slice(0, 7), sel: today() }, evEdit: null, push: null, pushOn: false, history: [], offers: [], offersMeta: null, members: {},
  histMap: new Map(),
  listId: null, view: 'list', offerFilter: 'match',
  editing: null, importPreview: null, importMarket: null, authMode: 'signin',
  unsubs: []
};

const $ = (s) => document.querySelector(s);
const offersFor = (item) => matchOffers(item, S.offers);
const activeOffers = () => liveOffers(S.offers);

/* ---------- Theme ---------- */

function loadTheme() { try { return localStorage.getItem('ez-theme') || 'system'; } catch (e) { return 'system'; } }
function applyTheme(t) {
  if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
  else document.documentElement.removeAttribute('data-theme');
  document.querySelectorAll('[data-theme-set]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.getAttribute('data-theme-set') === t));
  });
}
function setTheme(t) {
  applyTheme(t);
  try { localStorage.setItem('ez-theme', t); } catch (e) { }
  if (S.store && S.me) S.store.setUserPrefs(S.me.uid, { theme: t }).catch(() => { });
}

/* ---------- Toast & writes ---------- */

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}
function handleErr(e) {
  const c = e && e.code;
  console.warn(e);
  if (c === 'permission-denied') { S.canWrite = false; render(); toast('Nicht gespeichert: Dein Konto ist nicht freigeschaltet.'); }
  else if (c === 'resource-exhausted') toast('Zu viele Änderungen auf einmal. Bitte kurz warten.');
  else if (c === 'not-found') toast('Der Eintrag existiert nicht mehr.');
  else toast('Nicht gespeichert. Bitte nochmal versuchen.');
}
// Firestore applies writes locally at once and confirms later, so the UI never
// waits on the network; only failures surface.
function write(fn) {
  if (!S.store) { toast('Keine Verbindung zum Speicher.'); return Promise.resolve(false); }
  return Promise.resolve().then(fn).then(() => true, (e) => { handleErr(e); return false; });
}
function arm(btn, label, fn) {
  if (btn.classList.contains('armed')) { btn.classList.remove('armed'); btn.textContent = btn.dataset.label; fn(); return; }
  btn.dataset.label = btn.textContent;
  btn.classList.add('armed'); btn.textContent = label;
  setTimeout(() => { if (btn.classList.contains('armed')) { btn.classList.remove('armed'); btn.textContent = btn.dataset.label; } }, 3500);
}

/* ---------- Data actions ---------- */

function currentList() {
  return S.lists.find((l) => l.id === S.listId) || S.lists[0] || null;
}
// Private lists live under private/<uid>/, where the rules let only that
// account read or write. Shared and private records are merged for display
// and carry _priv so every write goes back to the right place.
function privColl(name) { return 'private/' + S.me.uid + '/' + name; }
function listColl(list) { return list && list._priv ? privColl('lists') : 'lists'; }
function itemColl(item) { return item && item._priv ? privColl('items') : 'items'; }
function listById(id) { return S.lists.find((l) => l.id === id) || null; }
function canEditList(list) { return Boolean(list) && S.canWrite && (list._priv || S.isAdmin); }
function mergeData() {
  const byOrder = (a, b) => (a.order || 0) - (b.order || 0) || (a.createdAt || 0) - (b.createdAt || 0);
  S.lists = S.shared.lists.slice().sort(byOrder).concat(S.priv.lists.slice().sort(byOrder));
  S.items = S.shared.items.concat(S.priv.items);
  S.events = S.shared.events.concat(S.priv.events);
}
function histId(key) { return slug(key).slice(0, 150); }

function learn(name, unit, category, bump) {
  const key = fold(name);
  if (!key) return;
  const h = S.histMap.get(key);
  const data = { name, unit: unit || '', category, count: (h ? h.count || 0 : 0) + (bump ? 1 : 0), lastUsed: Date.now() };
  write(() => S.store.set('history', histId(key), data));
}

function addItem(raw, extra = {}) {
  const p = parseEntry(raw);
  if (!p.name) return;
  const list = extra.list || currentList();
  if (!list) { toast('Lege zuerst eine Liste an.'); return; }
  const key = fold(p.name);
  const dup = S.items.find((i) => i.listId === list.id && fold(i.name) === key);
  if (dup && !dup.done) {
    if (p.qty != null) write(() => S.store.update(itemColl(dup), dup.id, { qty: p.qty, unit: p.unit || dup.unit || '', updatedAt: Date.now() }));
    toast(dup.name + ' steht schon auf der Liste.');
    return;
  }
  if (dup && dup.done) {
    write(() => S.store.update(itemColl(dup), dup.id, { done: false, doneBy: null, doneAt: null, qty: p.qty != null ? p.qty : dup.qty, unit: p.unit || dup.unit || '', updatedAt: Date.now() }));
    toast(dup.name + ' ist wieder auf der Liste.');
    return;
  }
  const h = S.histMap.get(key);
  const now = Date.now();
  const doc = {
    listId: list.id, name: p.name, qty: p.qty,
    unit: p.unit || (p.qty != null && h ? h.unit || '' : ''),
    category: extra.category || (h && h.category) || guessCat(p.name),
    note: extra.note || '', done: false,
    addedBy: S.me.uid, doneBy: null, doneAt: null, createdAt: now, updatedAt: now
  };
  write(() => S.store.set(list._priv ? privColl('items') : 'items', S.store.newId('items'), doc));
  // Private entries stay out of the shared suggestions.
  if (!list._priv) learn(p.name, doc.unit, doc.category, true);
  if (extra.list) toast(p.name + ' steht jetzt auf ' + extra.list.name + '.');
}

function toggleItem(id) {
  const it = S.items.find((i) => i.id === id);
  if (!it) return;
  const done = !it.done;
  write(() => S.store.update(itemColl(it), id, { done, doneBy: done ? S.me.uid : null, doneAt: done ? Date.now() : null, updatedAt: Date.now() }));
}

function clearDone(listId) {
  const done = S.items.filter((i) => i.listId === listId && i.done);
  write(() => S.store.batch(done.map((i) => ({ op: 'delete', coll: itemColl(i), id: i.id }))))
    .then((ok) => { if (ok) toast(done.length + ' erledigte Artikel entfernt.'); });
}

function createList(name, market, priv) {
  const own = priv ? S.priv.lists : S.shared.lists;
  const order = own.reduce((m, l) => Math.max(m, l.order || 0), 0) + 1;
  const id = S.store.newId('lists');
  S.listId = id;
  try { localStorage.setItem('ez-list', id); } catch (e) { }
  write(() => S.store.set(priv ? privColl('lists') : 'lists', id, { name, market, order, catOrder: DEFAULT_ORDER.slice(), createdAt: Date.now(), createdBy: S.me.uid }));
}

function deleteList(list) {
  const ops = S.items.filter((i) => i.listId === list.id).map((i) => ({ op: 'delete', coll: itemColl(i), id: i.id }));
  ops.push({ op: 'delete', coll: listColl(list), id: list.id });
  write(() => S.store.batch(ops)).then((ok) => { if (ok) toast('Liste „' + list.name + '“ gelöscht.'); });
}

/* ---------- People ---------- */

function personColor(uid) {
  let h = 0;
  for (let i = 0; i < uid.length; i++) h = (h * 31 + uid.charCodeAt(i)) >>> 0;
  return PERSON_COLORS[h % PERSON_COLORS.length];
}
function person(uid) {
  const m = uid && S.members[uid];
  return { name: (m && m.name) || 'Jemand', color: (m && m.color) || (uid ? personColor(uid) : 'var(--other)') };
}
function initials(name) {
  const p = String(name || '?').trim().split(/\s+/);
  return ((p[0] || '?').charAt(0) + (p.length > 1 ? p[p.length - 1].charAt(0) : '')).toUpperCase();
}
function avatar(uid, cls) {
  if (!uid) return '';
  const p = person(uid);
  return '<span class="' + cls + '" style="--c:' + esc(p.color) + '" title="' + esc(p.name) + '" aria-label="' + esc(p.name) + '">' + esc(initials(p.name)) + '</span>';
}

/* ---------- Rendering: header ---------- */

function renderSync() {
  const el = $('#sync');
  let st, txt;
  if (S.store && S.store.isDemo) { st = 'live'; txt = 'Demo'; }
  else if (!navigator.onLine) { st = 'off'; txt = 'Offline'; }
  else if (S.live && S.pending) { st = 'wait'; txt = 'Speichert …'; }
  else if (S.live) { st = 'live'; txt = 'Live synchron'; }
  else { st = 'wait'; txt = 'Verbinde …'; }
  el.setAttribute('data-state', st);
  el.lastElementChild.textContent = txt;
  $('#offlineBanner').hidden = navigator.onLine;
}

const LOCK = '<svg class="lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="privat"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';

function renderChips() {
  const cur = currentList();
  let html = S.lists.map((l) => {
    const open = S.items.filter((i) => i.listId === l.id && !i.done).length;
    return '<button type="button" class="chip" data-list="' + esc(l.id) + '" aria-pressed="' + Boolean(cur && cur.id === l.id) + '" style="--m:' + mk(l.market).color + '">' +
      '<span class="dot"></span>' + esc(l.name) + (l._priv ? LOCK : '') + (open ? ' <span class="count num">' + open + '</span>' : '') + '</button>';
  }).join('');
  if (S.loaded && S.canWrite) html += '<button type="button" class="chip ghost" data-act="new-list">+ Liste</button>';
  $('#listChips').innerHTML = html;
}

/* ---------- Rendering: list ---------- */

function itemRow(it) {
  const offers = it.done ? [] : offersFor(it);
  const meta = [];
  if (it.note) meta.push('<span>' + esc(it.note) + '</span>');
  if (offers.length) {
    const o = offers[0];
    meta.push('<span class="tag' + (o._state === 'soon' ? ' later' : '') + '">' + esc(mk(o.market).name) + ' ' + euro.format(o.price) +
      (o._state === 'soon' && o.validFrom ? ' ab ' + esc(fmtDay(o.validFrom).split(',')[0]) : '') + '</span>' +
      (offers.length > 1 ? '<span>+' + (offers.length - 1) + ' weitere</span>' : ''));
  }
  const q = fmtQty(it.qty, it.unit);
  return '<li class="item' + (it.done ? ' done' : '') + '" data-id="' + esc(it.id) + '">' +
    '<button type="button" class="check" data-act="toggle" aria-label="' + esc(it.name) + (it.done ? ' wieder auf die Liste' : ' abhaken') + '"><span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg></span></button>' +
    '<button type="button" class="ibody" data-act="edit">' +
    '<span class="line1">' + (q ? '<span class="qty">' + esc(q) + '</span>' : '') + '<span class="iname">' + esc(it.name) + '</span></span>' +
    (meta.length ? '<span class="imeta">' + meta.join('') + '</span>' : '') +
    '</button>' + avatar(it.done ? it.doneBy : it.addedBy, 'who') + '</li>';
}

function catOrderOf(list) {
  const order = (list.catOrder && list.catOrder.length ? list.catOrder : DEFAULT_ORDER).filter((c) => CAT_BY_ID[c]);
  DEFAULT_ORDER.forEach((c) => { if (order.indexOf(c) < 0) order.push(c); });
  return order;
}

function renderList() {
  const body = $('#listBody');
  $('#roBanner').hidden = S.canWrite;
  $('#addInput').disabled = !S.canWrite;
  if (!S.loaded) { body.innerHTML = '<div class="empty"><p>Listen werden geladen …</p></div>'; return; }
  const list = currentList();
  if (!list) {
    body.innerHTML = '<div class="empty"><h2>Noch keine Liste</h2><p>Lege für jeden Markt eine eigene Liste an. Ihr seht beide sofort jede Änderung.</p>' +
      (S.canWrite && S.isAdmin ? '<div class="row"><button class="btn primary" data-act="quick-lists" type="button">Lidl, Aldi Nord und Rewe anlegen</button></div>' : '<p>Gemeinsame Listen legt der Admin an.</p>') +
      (S.canWrite ? '<div class="row"><button class="btn" data-act="new-list" type="button">Private Liste anlegen</button></div>' : '') +
      '</div>';
    return;
  }
  const items = S.items.filter((i) => i.listId === list.id);
  const open = items.filter((i) => !i.done);
  const done = items.filter((i) => i.done).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
  if (!items.length) {
    body.innerHTML = '<div class="empty"><h2>' + esc(list.name) + ' ist leer</h2><p>Tippe oben ein, was ihr braucht. Menge geht gleich mit: „2 kg Äpfel“, „3x Joghurt“, „Milch 2“.</p></div>';
    return;
  }
  let html = '';
  const onOffer = open.filter((i) => offersFor(i).length).length;
  if (onOffer) html += '<div class="hint-offers"><span class="tag">%</span>' + onOffer + (onOffer === 1 ? ' Artikel ist' : ' Artikel sind') + ' gerade irgendwo im Angebot.</div>';
  catOrderOf(list).forEach((cid) => {
    const g = open.filter((i) => (CAT_BY_ID[i.category] ? i.category : 'sonst') === cid)
      .sort((a, b) => a.name.localeCompare(b.name, 'de'));
    if (!g.length) return;
    html += '<section class="group"><h3>' + esc(CAT_BY_ID[cid].name) + '<span class="num">' + g.length + '</span></h3><ul class="items">' + g.map(itemRow).join('') + '</ul></section>';
  });
  if (!open.length) html += '<div class="empty"><h2>Alles im Wagen</h2><p>Alle Artikel sind abgehakt.</p></div>';
  if (done.length) {
    html += '<section class="group"><h3>Im Wagen · ' + done.length + (S.canWrite ? '<button class="linkbtn danger" type="button" data-act="clear-done">Erledigte entfernen</button>' : '') + '</h3><ul class="items">' + done.map(itemRow).join('') + '</ul></section>';
  }
  body.innerHTML = html;
}

/* ---------- Suggestions ---------- */

function renderSuggest() {
  const box = $('#suggest');
  const q = fold(parseEntry($('#addInput').value).name);
  if (!q || document.activeElement !== $('#addInput')) { box.hidden = true; return; }
  const list = currentList();
  const onList = {};
  S.items.forEach((i) => { if (list && i.listId === list.id && !i.done) onList[fold(i.name)] = 1; });
  const hits = S.history.filter((h) => {
    const f = fold(h.name);
    return f !== q && !onList[f] && (f.indexOf(q) === 0 || f.indexOf(' ' + q) >= 0 || (q.length >= 3 && f.indexOf(q) >= 0));
  }).sort((a, b) => (b.count || 0) - (a.count || 0)).slice(0, 5);
  if (!hits.length) { box.hidden = true; return; }
  box.innerHTML = hits.map((h) => '<li><button type="button" data-suggest="' + esc(h.name) + '">' + esc(h.name) + '<small>' + esc((CAT_BY_ID[h.category] || CAT_BY_ID.sonst).name) + '</small></button></li>').join('');
  box.hidden = false;
}

/* ---------- Rendering: offers ---------- */

function offerCard(o, matched, inSheet) {
  const disc = o.oldPrice && o.oldPrice > o.price ? Math.round((1 - o.price / o.oldPrice) * 100) : 0;
  const valid = o._state === 'soon' && o.validFrom ? 'ab ' + fmtDay(o.validFrom) : (o.validTo ? 'bis ' + fmtDay(o.validTo) : '');
  return '<li class="offer' + (matched ? ' match' : '') + '">' +
    '<div class="otitle">' + esc(o.title) + '</div>' +
    '<div class="oprice"><strong>' + euro.format(o.price) + '</strong>' +
    (o.oldPrice ? '<s>' + euro.format(o.oldPrice) + '</s>' : '') + (disc >= 5 ? '<span class="disc">−' + disc + ' %</span>' : '') + '</div>' +
    '<div class="osub"><span class="mk" style="--m:' + mk(o.market).color + '">' + esc(mk(o.market).name) + '</span>' +
    (o.brand ? '<span>' + esc(o.brand) + '</span>' : '') + (o.size ? '<span>' + esc(o.size) + '</span>' : '') +
    (valid ? '<span>' + esc(valid) + '</span>' : '') + '</div>' +
    (matched ? '<div class="osub" style="grid-column:1/-1"><span>Passt zu: ' + esc(matched) + '</span></div>' : '') +
    (S.canWrite && !matched && !inSheet ? '<button type="button" class="linkbtn oadd" data-act="offer-add" data-offer="' + esc(o.id) + '">+ Auf die Liste</button>' : '') +
    '</li>';
}

function renderOffers() {
  const f = S.offerFilter;
  const segs = [['match', 'Für meine Listen'], ['all', 'Alle']].concat(OFFER_MARKETS.map((m) => [m, MARKETS[m].name]));
  $('#offerFilter').innerHTML = segs.map((s) => '<button type="button" class="chip" data-offer-filter="' + s[0] + '" aria-pressed="' + (f === s[0]) + '"' +
    (MARKETS[s[0]] ? ' style="--m:' + MARKETS[s[0]].color + '"><span class="dot"></span>' : '>') + esc(s[1]) + '</button>').join('');

  const meta = S.offersMeta;
  const act = activeOffers();
  const counts = OFFER_MARKETS.map((m) => MARKETS[m].name + ' ' + act.filter((o) => o.market === m).length).join(' · ');
  $('#offersMeta').textContent = act.length ? counts + (meta && meta.updatedAt ? ' · aktualisiert ' + ago(meta.updatedAt) : '') : 'Noch keine aktuellen Angebote eingetragen.';

  const hasKey = Boolean(getApiKey()) || (S.store && S.store.isDemo);
  $('#flyerNoKey').hidden = hasKey;
  $('#flyerTool').hidden = !hasKey;

  const q = fold($('#offerSearch').value);
  const body = $('#offersBody');
  if (!S.loaded) { body.innerHTML = '<div class="empty"><p>Angebote werden geladen …</p></div>'; return; }

  if (f === 'match') {
    const rows = [];
    const seen = {};
    S.items.filter((i) => !i.done).forEach((it) => {
      offersFor(it).forEach((o) => {
        if (q && fold(o.title).indexOf(q) < 0) return;
        if (!seen[o.id]) { seen[o.id] = []; rows.push(o); }
        if (seen[o.id].indexOf(it.name) < 0) seen[o.id].push(it.name);
      });
    });
    if (!rows.length) {
      body.innerHTML = '<div class="empty"><h2>Gerade nichts im Angebot</h2><p>' +
        (act.length ? 'Keiner eurer Artikel ist in den eingetragenen Angeboten. Unter „Alle“ siehst du sämtliche Angebote.' : 'Trag die Angebote der Woche unten ein. Danach markiert die Liste alles, was irgendwo günstiger ist.') + '</p></div>';
      return;
    }
    rows.sort((a, b) => a.market.localeCompare(b.market) || a.price - b.price);
    body.innerHTML = '<ul class="offers">' + rows.map((o) => offerCard(o, seen[o.id].join(', '))).join('') + '</ul>';
    return;
  }
  const list = act.filter((o) => (f === 'all' || o.market === f) && (!q || fold(o.title + ' ' + (o.brand || '')).indexOf(q) >= 0))
    .sort((a, b) => a.market.localeCompare(b.market) || a.title.localeCompare(b.title, 'de'));
  body.innerHTML = list.length ? '<ul class="offers">' + list.map((o) => offerCard(o, '')).join('') + '</ul>'
    : '<div class="empty"><h2>Keine Angebote</h2><p>' + (q ? 'Nichts gefunden für „' + esc($('#offerSearch').value) + '“.' : 'Für diesen Markt ist nichts eingetragen. Unten kannst du Angebote eintragen.') + '</p></div>';
}

function renderOfferBadge() {
  let n = 0;
  S.items.forEach((i) => { if (!i.done && offersFor(i).length) n++; });
  const b = $('#offerBadge');
  b.hidden = !n; b.textContent = n;
}

function renderImportPreview() {
  const box = $('#flyerPreview');
  const p = S.importPreview;
  if (!p) { box.innerHTML = ''; return; }
  if (!p.length) { box.innerHTML = '<p class="status">Auf den Bildern wurden keine Angebote erkannt. Versuche schärfere oder näher aufgenommene Bilder.</p>'; return; }
  box.innerHTML = '<div class="eyebrow" style="margin-bottom:8px">' + p.length + ' erkannt · prüfen und übernehmen</div><ul class="preview">' +
    p.map((o, i) => '<li><label><input type="checkbox" data-prev="' + i + '" checked><span>' + esc(o.title) + (o.size ? ' · ' + esc(o.size) : '') +
      (o.validTo ? ' <small class="muted">bis ' + esc(fmtDay(o.validTo)) + '</small>' : '') + '</span><b class="num">' + euro.format(o.price) + '</b></label></li>').join('') +
    '</ul><div class="row" style="justify-content:flex-start;margin-top:10px"><button class="btn primary" type="button" data-act="import-save">Übernehmen</button><button class="btn" type="button" data-act="import-cancel">Verwerfen</button></div>';
}

/* ---------- Rendering: settings ---------- */

// Admin only: who may open the lists. The admin is fixed in the Firestore rules;
// everyone else needs their address in config/access.
function renderAccessCard() {
  const emails = S.access.emails || [];
  const byEmail = {};
  Object.keys(S.members).forEach((uid) => { const m = S.members[uid]; if (m.email) byEmail[m.email] = uid; });
  const rows = emails.map((e) => {
    const uid = byEmail[e];
    return '<li><span style="min-width:0;overflow-wrap:anywhere">' + (uid ? esc(person(uid).name) + ' · ' : '') + esc(e) +
      '<br><small class="muted">' + (uid ? 'hat Zugang' : 'freigeschaltet, noch nicht angemeldet') + '</small></span>' +
      '<button class="btn danger" type="button" data-access-remove="' + esc(e) + '">Entfernen</button></li>';
  }).join('');
  return '<div class="card"><h2>Zugang</h2>' +
    '<p class="status" style="margin:0">Du bist Admin. Außer dir sehen nur diese Adressen die Listen. Wer hier fehlt, kommt nicht hinein, auch mit eigenem Konto nicht.</p>' +
    (rows ? '<ul class="access">' + rows + '</ul>' : '<p class="status" style="margin:0"><b>Nur du hast Zugang.</b></p>') +
    '<div class="keyrow"><input class="search" id="accessEmail" type="email" inputmode="email" autocomplete="off" placeholder="E-Mail der zweiten Person" aria-label="E-Mail freischalten">' +
    '<button class="btn primary" type="button" data-act="access-add">Freischalten</button></div></div>';
}


function renderSettings() {
  const box = $('#settingsBody');
  if (box.contains(document.activeElement) && /INPUT|SELECT/.test(document.activeElement.tagName)) { S.settingsStale = true; return; }
  S.settingsStale = false;
  let html = '';
  const me = S.me ? person(S.me.uid) : null;
  html += '<div class="card"><h2>Konto</h2><div class="me">' + (S.me ? avatar(S.me.uid, 'av') : '') +
    '<div style="min-width:0"><div style="font-weight:700">' + esc(me ? me.name : '') + '</div><div class="status" style="overflow-wrap:anywhere">' + esc(S.me ? S.me.email : '') + '</div></div></div>' +
    '<div class="field"><label for="myName">Angezeigter Name</label><input id="myName" data-myname value="' + esc(me ? me.name : '') + '"' + (S.canWrite ? '' : ' disabled') + '></div>' +
    (S.canWrite ? '' : '<p class="status err" style="margin:0">Dein Konto ist noch nicht freigeschaltet. Bitte den Admin, deine E-Mail-Adresse unter Einstellungen → Zugang einzutragen.</p>') + '</div>';

  if (S.isAdmin) html += renderAccessCard();

  const admin = S.canWrite && S.isAdmin;
  html += renderPushCard();

  html += '<div class="card"><h2>Listen</h2><p class="status" style="margin:0">' +
    (admin ? 'Private Listen (' + LOCK + ') sieht nur, wer sie angelegt hat. Auch du als Admin siehst die privaten Listen anderer nicht.' : 'Gemeinsame Listen ändert der Admin. Deine privaten Listen (' + LOCK + ') siehst nur du.') + '</p><div class="lists-edit">';
  S.lists.forEach((l, idx) => {
    const order = catOrderOf(l);
    const can = canEditList(l);
    const dis = can ? '' : ' disabled';
    html += '<div class="lrow">' + (l._priv ? '<div class="eyebrow">' + LOCK + ' Privat · nur für dich</div>' : '<div class="eyebrow">Gemeinsam</div>') + '<div class="grid2">' +
      '<div class="field"><label for="ln-' + idx + '">Name</label><input id="ln-' + idx + '" data-lname="' + esc(l.id) + '" value="' + esc(l.name) + '"' + dis + '></div>' +
      '<div class="field"><label for="lm-' + idx + '">Markt</label><select id="lm-' + idx + '" data-lmarket="' + esc(l.id) + '"' + dis + '>' +
      Object.keys(MARKETS).map((m) => '<option value="' + m + '"' + (l.market === m ? ' selected' : '') + '>' + esc(MARKETS[m].name) + '</option>').join('') +
      '</select></div></div>' +
      '<details><summary class="lbl" style="cursor:pointer">Reihenfolge der Gänge im Laden</summary><ul class="order" style="margin-top:8px">' +
      order.map((cid, i) => '<li><span>' + esc(CAT_BY_ID[cid].name) + '</span>' +
        '<button type="button" aria-label="Nach oben" data-move="' + esc(l.id) + '" data-cat="' + cid + '" data-dir="-1"' + (i === 0 || !can ? ' disabled' : '') + '>↑</button>' +
        '<button type="button" aria-label="Nach unten" data-move="' + esc(l.id) + '" data-cat="' + cid + '" data-dir="1"' + (i === order.length - 1 || !can ? ' disabled' : '') + '>↓</button></li>').join('') +
      '</ul></details>' +
      (can ? '<div><button class="btn danger" type="button" data-del-list="' + esc(l.id) + '">Liste löschen</button></div>' : '') +
      '</div>';
  });
  if (S.canWrite) html += '<button class="btn" type="button" data-act="new-list">+ Neue Liste</button>';
  html += '</div></div>';

  html += '<div class="card"><h2>Vorschläge</h2><p class="status" style="margin:0">Die App merkt sich ' + S.history.length + ' Artikel mit Gang und Einheit und schlägt sie beim Tippen vor.</p>' +
    (admin && S.history.length ? '<div><button class="btn danger" type="button" data-act="clear-history">Gelernte Artikel löschen</button></div>' : '') + '</div>';

  const act = activeOffers().length;
  html += '<div class="card"><h2>Angebote</h2><p class="status" style="margin:0">' + act + ' aktuelle, ' + (S.offers.length - act) + ' abgelaufene Angebote gespeichert.</p>' +
    (admin && S.offers.length > act ? '<div><button class="btn" type="button" data-act="prune-offers">Abgelaufene entfernen</button></div>' : '') + '</div>';
  box.innerHTML = html;

  const k = getApiKey();
  $('#apiKeyStatus').textContent = k ? 'Schlüssel gespeichert (…' + k.slice(-4) + ').' : 'Kein Schlüssel gespeichert.';
  $('#appVersion').textContent = 'Version ' + APP_VERSION + (S.store && S.store.isDemo ? ' · Demo' : '');
}

/* ---------- Render dispatcher ---------- */

let renderQueued = false;
function render() {
  if (renderQueued || !S.started) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    renderSync();
    renderChips();
    renderOfferBadge();
    renderCalBadge();
    if (S.view === 'list') renderList();
    if (S.view === 'calendar') renderCalendar();
    if (S.view === 'offers') renderOffers();
    if (S.view === 'settings') renderSettings();
  });
}

const APP_VIEWS = ['list', 'calendar', 'offers', 'settings'];
const ALL_VIEWS = APP_VIEWS.concat(['auth', 'verify', 'gate']);
function showOnly(v) {
  ALL_VIEWS.forEach((n) => { $('#view-' + n).hidden = n !== v; });
  const inApp = APP_VIEWS.indexOf(v) >= 0;
  $('#tabbar').hidden = !inApp;
  $('#listChips').hidden = v !== 'list';
  $('#sync').hidden = !inApp;
}
function setView(v) {
  S.view = v;
  if (v === 'settings') refreshPush();
  showOnly(v);
  document.querySelectorAll('.tab').forEach((t) => {
    if (t.getAttribute('data-view') === v) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
  });
  window.scrollTo(0, 0);
  render();
}

/* ---------- Edit sheet ---------- */

function openSheet(id) {
  const it = S.items.find((i) => i.id === id);
  if (!it) return;
  S.editing = id;
  $('#sheetTitle').textContent = it.name;
  $('#eName').value = it.name;
  $('#eQty').value = it.qty != null ? String(it.qty).replace('.', ',') : '';
  $('#eUnit').innerHTML = UNITS.map((u) => '<option value="' + u + '"' + ((it.unit || '') === u ? ' selected' : '') + '>' + (u || '–') + '</option>').join('');
  $('#eCat').innerHTML = CATS.map((c) => '<option value="' + c.id + '"' + (it.category === c.id ? ' selected' : '') + '>' + esc(c.name) + '</option>').join('');
  $('#eList').innerHTML = S.lists.map((l) => '<option value="' + esc(l.id) + '"' + (it.listId === l.id ? ' selected' : '') + '>' + esc(l.name) + (l._priv ? ' (privat)' : '') + '</option>').join('');
  $('#eNote').value = it.note || '';
  const offers = offersFor(it);
  $('#eOffers').innerHTML = offers.length ? '<div class="lbl" style="margin-bottom:6px">Im Angebot</div><ul class="offers">' + offers.slice(0, 4).map((o) => offerCard(o, '', true)).join('') + '</ul>' : '';
  let audit = '';
  if (it.addedBy || it.createdAt) audit += '<div>' + avatar(it.addedBy, 'av sm') + '<span>Hinzugefügt von ' + esc(person(it.addedBy).name) + ' · ' + esc(ago(it.createdAt)) + '</span></div>';
  if (it.done) audit += '<div>' + avatar(it.doneBy, 'av sm') + '<span>Abgehakt von ' + esc(person(it.doneBy).name) + ' · ' + esc(ago(it.doneAt)) + '</span></div>';
  $('#eAudit').innerHTML = audit;
  ['eName', 'eQty', 'eUnit', 'eCat', 'eList', 'eNote', 'eSave', 'eDelete'].forEach((k) => { $('#' + k).disabled = !S.canWrite; });
  $('#backdrop').hidden = false;
  $('#sheet').hidden = false;
}
function closeSheet() {
  S.editing = null;
  $('#sheet').hidden = true;
  if ($('#newListSheet').hidden && $('#evSheet').hidden) $('#backdrop').hidden = true;
  const del = $('#eDelete');
  if (del.classList.contains('armed')) { del.classList.remove('armed'); del.textContent = del.dataset.label; }
}
function saveSheet() {
  const id = S.editing;
  const it = S.items.find((i) => i.id === id);
  if (!it) { closeSheet(); toast('Der Artikel wurde inzwischen gelöscht.'); return; }
  const name = cap($('#eName').value.trim()) || it.name;
  const data = {
    name, qty: parseNum($('#eQty').value), unit: $('#eUnit').value,
    category: $('#eCat').value, listId: $('#eList').value, note: $('#eNote').value.trim(), updatedAt: Date.now()
  };
  closeSheet();
  const target = listById(data.listId);
  const toPriv = Boolean(target && target._priv);
  if (toPriv !== Boolean(it._priv)) {
    // Moving between a shared and a private list: the item changes storage.
    const full = Object.assign({}, it, data);
    delete full.id; delete full._priv;
    write(() => S.store.batch([
      { op: 'delete', coll: itemColl(it), id },
      { op: 'set', coll: toPriv ? privColl('items') : 'items', id, data: full }
    ]));
  } else {
    write(() => S.store.update(itemColl(it), id, data));
  }
  if (!toPriv && (data.category !== it.category || data.unit !== it.unit || name !== it.name)) learn(name, data.unit, data.category, false);
}

/* ---------- New list ---------- */

function setNewListVis(v) {
  S.newListVis = v;
  document.querySelectorAll('[data-vis]').forEach((b) => b.setAttribute('aria-pressed', String(b.getAttribute('data-vis') === v)));
  $('#nlHint').textContent = v === 'private'
    ? (S.isAdmin ? 'Nur du siehst diese Liste. Andere mit Zugang sehen sie nicht.' : 'Nur du siehst diese Liste. Auch der Admin kann sie nicht öffnen.')
    : 'Alle mit Zugang sehen und bearbeiten diese Liste.';
}
function openNewList() {
  if (!S.canWrite) return;
  $('#nlName').value = '';
  $('#nlMarket').innerHTML = Object.keys(MARKETS).map((m) => '<option value="' + m + '"' + (m === 'none' ? ' selected' : '') + '>' + esc(MARKETS[m].name) + '</option>').join('');
  const shared = document.querySelector('[data-vis="shared"]');
  shared.disabled = !S.isAdmin;
  shared.title = S.isAdmin ? '' : 'Gemeinsame Listen legt der Admin an.';
  setNewListVis(S.isAdmin ? 'shared' : 'private');
  $('#backdrop').hidden = false;
  $('#newListSheet').hidden = false;
  setTimeout(() => $('#nlName').focus(), 50);
}
function closeNewList() {
  $('#newListSheet').hidden = true;
  if ($('#sheet').hidden && $('#evSheet').hidden) $('#backdrop').hidden = true;
}
function submitNewList() {
  const name = $('#nlName').value.trim().slice(0, 40);
  if (!name) { toast('Gib der Liste einen Namen.'); $('#nlName').focus(); return; }
  const priv = S.newListVis === 'private' || !S.isAdmin;
  createList(name, $('#nlMarket').value, priv);
  closeNewList();
  setView('list');
  toast(priv ? 'Private Liste „' + name + '“ angelegt.' : 'Liste „' + name + '“ angelegt.');
}

/* ---------- Calendar ---------- */

const dayLong = new Intl.DateTimeFormat('de-DE', { weekday: 'long', day: 'numeric', month: 'long' });
const dayShort = new Intl.DateTimeFormat('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' });
const monthFmt = new Intl.DateTimeFormat('de-DE', { month: 'long', year: 'numeric' });

function evColl(ev) { return ev && ev._priv ? privColl('events') : 'events'; }
function kindOf(ev) { return KIND_BY_ID[ev.kind] ? ev.kind : 'sonst'; }
function isDone(ev, iso) { return Boolean(ev.done && ev.done[iso]); }
const byTime = (a, b) => (a.time || '99').localeCompare(b.time || '99') || String(a.title).localeCompare(String(b.title), 'de');
function eventsOn(iso) { return S.events.filter((ev) => occursOn(ev, iso)).sort(byTime); }
function dayLabel(iso) {
  const t = today();
  const long = dayLong.format(parseIso(iso));
  if (iso === t) return 'Heute · ' + long;
  if (iso === addDays(t, 1)) return 'Morgen · ' + long;
  if (iso === addDays(t, -1)) return 'Gestern · ' + long;
  return long;
}

function evRow(ev, iso, withDate) {
  const done = isDone(ev, iso);
  const k = kindOf(ev);
  const meta = ['<span class="kind" style="--k:var(--k-' + k + ')">' + esc(KIND_BY_ID[k].name) + '</span>'];
  if (withDate) meta.push('<span>' + esc(dayShort.format(parseIso(iso))) + '</span>');
  const rep = describeRepeat(ev);
  if (rep) meta.push('<span>↻ ' + esc(rep) + '</span>');
  if (ev._priv) meta.push('<span>' + LOCK + ' privat</span>');
  if (done) meta.push('<span>erledigt von ' + esc(person(ev.done[iso]).name) + '</span>');
  const list = k === 'einkauf' && ev.listId ? listById(ev.listId) : null;
  return '<li class="item evrow' + (done ? ' done' : '') + '" style="--k:var(--k-' + k + ')" data-ev="' + esc(ev.id) + '" data-day="' + iso + '">' +
    '<button type="button" class="check" data-act="ev-toggle" aria-label="' + esc(ev.title) + (done ? ' wieder öffnen' : ' abhaken') + '"><span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg></span></button>' +
    '<button type="button" class="ibody" data-act="ev-edit">' +
    '<span class="line1">' + (ev.time ? '<span class="qty">' + esc(ev.time) + '</span>' : '') + '<span class="iname">' + esc(ev.title) + '</span></span>' +
    '<span class="imeta">' + meta.join('') + '</span></button>' +
    (list ? '<button type="button" class="linkbtn side" data-open-list="' + esc(list.id) + '">' + esc(list.name) + ' ›</button>' : '') +
    '</li>';
}
function evSection(title, rows, cls) {
  return '<section class="group"><h3' + (cls ? ' class="' + cls + '"' : '') + '>' + esc(title) + '<span class="num">' + rows.length + '</span></h3><ul class="items">' +
    rows.map((r) => evRow(r[0], r[1], r[2])).join('') + '</ul></section>';
}

function renderCalendar() {
  const t = today();
  const first = S.cal.month + '-01';
  const y = +S.cal.month.slice(0, 4), m = +S.cal.month.slice(5, 7);
  const last = isoOf(new Date(y, m, 0, 12));
  const gridStart = addDays(first, 1 - isoWeekday(first));
  const gridEnd = addDays(last, 7 - isoWeekday(last));
  const byDay = {};
  S.events.forEach((ev) => occurrences(ev, gridStart, gridEnd).forEach((d) => { (byDay[d] = byDay[d] || []).push(ev); }));
  $('#calMonth').textContent = monthFmt.format(parseIso(first));
  let grid = WEEKDAYS_SHORT.map((w) => '<div class="calwd">' + w + '</div>').join('');
  for (let d = gridStart; d <= gridEnd; d = addDays(d, 1)) {
    const evs = (byDay[d] || []).slice().sort(byTime);
    const cls = 'calday' + (d.slice(0, 7) !== S.cal.month ? ' out' : '') + (d === t ? ' today' : '');
    grid += '<button type="button" class="' + cls + '" data-cal-day="' + d + '" aria-pressed="' + (d === S.cal.sel) + '" aria-label="' +
      esc(dayLong.format(parseIso(d)) + (evs.length ? ', ' + evs.length + (evs.length === 1 ? ' Termin' : ' Termine') : '')) + '">' +
      '<span class="n">' + parseIso(d).getDate() + '</span><span class="dots">' +
      evs.slice(0, 3).map((ev) => '<i class="' + (isDone(ev, d) ? 'ok' : '') + '" style="--k:var(--k-' + kindOf(ev) + ')"></i>').join('') + '</span></button>';
  }
  $('#calGrid').innerHTML = grid;

  const body = $('#calBody');
  if (!S.loaded) { body.innerHTML = '<div class="empty"><p>Termine werden geladen …</p></div>'; return; }
  let html = '';
  // Undone entries of the last two weeks, shown with today only.
  if (S.cal.sel === t) {
    const open = [];
    for (let d = addDays(t, -14); d < t; d = addDays(d, 1)) {
      S.events.forEach((ev) => { if (occursOn(ev, d) && !isDone(ev, d)) open.push([ev, d, true]); });
    }
    if (open.length) html += evSection('Noch offen', open, 'warn');
  }
  const sel = eventsOn(S.cal.sel).map((ev) => [ev, S.cal.sel, false]);
  html += sel.length ? evSection(dayLabel(S.cal.sel), sel)
    : '<section class="group"><h3>' + esc(dayLabel(S.cal.sel)) + '</h3><div class="empty slim"><p>Nichts geplant.</p></div></section>';
  if (S.cal.sel === t) {
    const next = [];
    for (let d = addDays(t, 1); d <= addDays(t, 7); d = addDays(d, 1)) eventsOn(d).forEach((ev) => next.push([ev, d, true]));
    if (next.length) html += evSection('Nächste 7 Tage', next);
  }
  if (!S.events.length) {
    html += '<div class="empty"><h2>Noch keine Termine</h2><p>Trag ein, wann ihr einkauft, putzt oder der Müll rausmuss. Wiederkehrendes wie „jeden Sonntag Bad putzen“ trägst du einmal ein.</p></div>';
  }
  body.innerHTML = html;
}

function renderCalBadge() {
  const t = today();
  let n = 0;
  S.events.forEach((ev) => { if (occursOn(ev, t) && !isDone(ev, t)) n++; });
  const b = $('#calBadge');
  b.hidden = !n; b.textContent = n;
}

function findEvent(id) { return S.events.find((e) => e.id === id) || null; }

function toggleEvent(ev, iso) {
  const done = !isDone(ev, iso);
  write(() => S.store.update(evColl(ev), ev.id, { ['done.' + iso]: done ? S.me.uid : null, updatedAt: Date.now() }));
}

/* Edit window. S.evEdit = {id, day, kind, vis, days} while it is open. */
function setPressed(sel, attr, val) {
  document.querySelectorAll(sel).forEach((b) => b.setAttribute('aria-pressed', String(b.getAttribute(attr) === String(val))));
}
// The "Wiederholen" choices map onto {freq, interval}; "custom" takes both
// from "Alle [N] [Tage|Wochen|Monate]".
const REPEAT_CHOICES = {
  none: ['none', 1], daily: ['daily', 1], weekly: ['weekly', 1], w2: ['weekly', 2], w4: ['weekly', 4], monthly: ['monthly', 1]
};
function repeatChoice(r) {
  const n = Math.max(1, parseInt(r && r.interval, 10) || 1);
  const freq = (r && r.freq) || 'none';
  const hit = Object.keys(REPEAT_CHOICES).find((k) => REPEAT_CHOICES[k][0] === freq && (freq === 'none' || REPEAT_CHOICES[k][1] === n));
  return hit || 'custom';
}
function evFormRepeat() {
  const choice = $('#evFreq').value;
  const [freq, interval] = choice === 'custom'
    ? [$('#evUnit').value, Math.min(99, Math.max(1, parseInt($('#evInterval').value, 10) || 1))]
    : REPEAT_CHOICES[choice];
  return {
    freq,
    interval,
    days: freq === 'weekly' ? Array.from(S.evEdit.days).sort() : [],
    until: freq !== 'none' ? $('#evUntil').value : ''
  };
}
function updateEvForm() {
  const f = S.evEdit;
  const choice = $('#evFreq').value;
  const freq = evFormRepeat().freq;
  setPressed('[data-kind]', 'data-kind', f.kind);
  setPressed('[data-evvis]', 'data-evvis', f.vis);
  document.querySelectorAll('[data-wd]').forEach((b) => b.setAttribute('aria-pressed', String(f.days.has(+b.getAttribute('data-wd')))));
  $('#evCustomRow').hidden = choice !== 'custom';
  $('#evDaysRow').hidden = freq !== 'weekly';
  $('#evUntilRow').hidden = freq === 'none';
  $('#evListRow').hidden = f.kind !== 'einkauf';
  const date = $('#evDate').value;
  $('#evRepeatText').textContent = date && freq !== 'none' ? describeRepeat({ date, repeat: evFormRepeat() }) : '';
}
function openEvent(ev, day) {
  if (!S.canWrite) return;
  const r = (ev && ev.repeat) || { freq: 'none', interval: 1, days: [], until: '' };
  const date = ev ? ev.date : day;
  S.evEdit = {
    id: ev ? ev.id : null, day, kind: ev ? kindOf(ev) : 'sonst', vis: ev && ev._priv ? 'private' : 'shared',
    days: new Set(r.days && r.days.length ? r.days : [isoWeekday(date)])
  };
  $('#evTitleH').textContent = ev ? 'Termin bearbeiten' : 'Neuer Termin';
  $('#evPresets').hidden = Boolean(ev);
  $('#evTitle').value = ev ? ev.title : '';
  $('#evDate').value = date;
  $('#evTime').value = ev ? ev.time || '' : '';
  const choice = repeatChoice(r);
  $('#evFreq').value = choice;
  $('#evInterval').value = choice === 'custom' ? Math.max(1, parseInt(r.interval, 10) || 1) : 8;
  $('#evUnit').value = choice === 'custom' && r.freq !== 'none' ? r.freq : 'weekly';
  $('#evUntil').value = r.until || '';
  $('#evList').innerHTML = '<option value="">Keine</option>' + S.lists.map((l) => '<option value="' + esc(l.id) + '"' + (ev && ev.listId === l.id ? ' selected' : '') + '>' + esc(l.name) + (l._priv ? ' (privat)' : '') + '</option>').join('');
  $('#evRemind').checked = ev ? ev.remind !== false : true;
  $('#evAudit').innerHTML = ev && ev.createdBy ? '<div>' + avatar(ev.createdBy, 'av sm') + '<span>Eingetragen von ' + esc(person(ev.createdBy).name) + '</span></div>' : '';
  const recurring = ev && r.freq && r.freq !== 'none';
  $('#evSkipRow').hidden = !recurring;
  if (recurring) $('#evSkip').textContent = 'Nur ' + dayShort.format(parseIso(day)) + ' auslassen';
  $('#evDelete').hidden = !ev;
  $('#evDelete').textContent = recurring ? 'Serie löschen' : 'Löschen';
  updateEvForm();
  $('#backdrop').hidden = false;
  $('#evSheet').hidden = false;
  if (!ev) setTimeout(() => $('#evTitle').focus(), 50);
}
function closeEvent() {
  S.evEdit = null;
  $('#evSheet').hidden = true;
  if ($('#sheet').hidden && $('#newListSheet').hidden) $('#backdrop').hidden = true;
  const del = $('#evDelete');
  if (del.classList.contains('armed')) { del.classList.remove('armed'); del.textContent = del.dataset.label; }
}
function saveEvent() {
  const f = S.evEdit;
  const title = $('#evTitle').value.trim().slice(0, 60);
  const date = $('#evDate').value;
  if (!title) { toast('Was steht an? Gib einen Titel ein.'); $('#evTitle').focus(); return; }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { toast('Bitte ein Datum wählen.'); return; }
  const repeat = evFormRepeat();
  if (repeat.freq === 'weekly' && !repeat.days.length) { toast('Wähle mindestens einen Wochentag.'); return; }
  if (repeat.until && repeat.until < date) { toast('Das Enddatum liegt vor dem ersten Termin.'); return; }
  const data = {
    title, kind: f.kind, date, time: $('#evTime').value || '', repeat,
    remind: $('#evRemind').checked, listId: f.kind === 'einkauf' ? $('#evList').value : '', updatedAt: Date.now()
  };
  const toPriv = f.vis === 'private';
  const old = f.id ? findEvent(f.id) : null;
  closeEvent();
  if (!old) {
    const full = Object.assign(data, { done: {}, skip: {}, createdBy: S.me.uid, createdAt: Date.now() });
    write(() => S.store.set(toPriv ? privColl('events') : 'events', S.store.newId('events'), full));
    S.cal.sel = date; S.cal.month = date.slice(0, 7);
    toast(toPriv ? 'Privaten Termin eingetragen.' : 'Termin eingetragen.');
  } else if (toPriv !== Boolean(old._priv)) {
    // Between shared and private the entry changes storage, like list items.
    const full = Object.assign({}, old, data);
    delete full.id; delete full._priv;
    write(() => S.store.batch([
      { op: 'delete', coll: evColl(old), id: old.id },
      { op: 'set', coll: toPriv ? privColl('events') : 'events', id: old.id, data: full }
    ]));
  } else {
    write(() => S.store.update(evColl(old), old.id, data));
  }
  render();
}

/* ---------- Reminders (Web Push) ---------- */

function pushSupported() { return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window; }
function iosNeedsInstall() { return /iPhone|iPad|iPod/.test(navigator.userAgent) && !navigator.standalone; }
function b64ToBytes(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
async function sha256hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function currentSub() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}
async function refreshPush() {
  const sub = await currentSub().catch(() => null);
  const on = Boolean(sub) && Notification.permission === 'granted';
  if (on !== S.pushOn) { S.pushOn = on; render(); }
}
function renderPushCard() {
  const key = S.push && S.push.publicKey;
  let status, btns = '';
  if (S.store && S.store.isDemo) status = 'In der Demo nicht verfügbar.';
  else if (iosNeedsInstall()) status = 'Auf dem iPhone gibt es Erinnerungen nur in der installierten App: in Safari über Teilen → „Zum Home-Bildschirm“ installieren und die App von dort öffnen.';
  else if (!pushSupported()) status = 'Dieser Browser kann keine Benachrichtigungen anzeigen.';
  else if (!key) status = 'Der Erinnerungsdienst ist noch nicht eingerichtet.' + (S.isAdmin ? ' Die Schritte stehen in der README unter „Erinnerungen einrichten“.' : ' Das erledigt der Admin.');
  else if (Notification.permission === 'denied') status = 'Benachrichtigungen sind für diese App blockiert. Erlaube sie in den Einstellungen des Handys und tippe dann hier noch einmal.';
  else if (S.pushOn) {
    status = '<b>Auf diesem Gerät eingeschaltet.</b>';
    btns = '<div class="row" style="justify-content:flex-start"><button class="btn" type="button" data-act="push-test">Probe anzeigen</button><button class="btn danger" type="button" data-act="push-off">Ausschalten</button></div>';
  } else {
    status = 'Auf diesem Gerät ausgeschaltet.';
    btns = '<div><button class="btn primary" type="button" data-act="push-on">Erinnerungen einschalten</button></div>';
  }
  if (!S.canWrite) btns = '';
  return '<div class="card"><h2>Erinnerungen</h2><p class="status" style="margin:0">Für Termine mit „Erinnern“: am Vortag ab 18 Uhr und am Tag selbst ab 7 Uhr. Gilt pro Gerät.</p>' +
    '<p class="status" style="margin:0">' + status + '</p>' + btns + '</div>';
}
async function enablePush() {
  const key = S.push && S.push.publicKey;
  if (!key) return;
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') { toast('Ohne Erlaubnis kann die App nicht erinnern.'); render(); return; }
  try {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    const want = b64ToBytes(key);
    if (sub && sub.options && sub.options.applicationServerKey) {
      const have = new Uint8Array(sub.options.applicationServerKey);
      if (have.length !== want.length || have.some((b, i) => b !== want[i])) { await sub.unsubscribe(); sub = null; }
    }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: want });
    const j = sub.toJSON();
    const id = (await sha256hex(j.endpoint)).slice(0, 40);
    const ok = await write(() => S.store.set(privColl('devices'), id, { endpoint: j.endpoint, keys: j.keys, ua: navigator.userAgent.slice(0, 200), createdAt: Date.now() }));
    if (ok) toast('Erinnerungen sind auf diesem Gerät eingeschaltet.');
  } catch (e) {
    console.warn(e);
    toast('Einschalten hat nicht geklappt. Bitte nochmal versuchen.');
  }
  refreshPush();
}
async function disablePush() {
  const sub = await currentSub().catch(() => null);
  if (sub) {
    const id = (await sha256hex(sub.endpoint)).slice(0, 40);
    await sub.unsubscribe().catch(() => { });
    write(() => S.store.remove(privColl('devices'), id));
  }
  toast('Erinnerungen auf diesem Gerät ausgeschaltet.');
  refreshPush();
}
async function testPush() {
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg) return;
  const t = today();
  const evs = eventsOn(addDays(t, 1));
  reg.showNotification(evs.length ? 'Morgen: ' + (evs.length === 1 ? evs[0].title : evs.length + ' Termine') : 'Einkaufszettel', {
    body: evs.length ? evs.map((e) => e.title).join(' · ') : 'So sieht eine Erinnerung aus.',
    icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', tag: 'probe', data: { url: './#kalender' }
  });
}

/* ---------- Offers import ---------- */

function getApiKey() { try { return localStorage.getItem('ez-anthropic-key') || ''; } catch (e) { return ''; } }

function normalizeOffer(o, market) {
  if (!o || typeof o !== 'object') return null;
  const price = parseNum(o.price);
  const title = String(o.title || '').trim().slice(0, 120);
  if (!title || price == null || price <= 0 || price > 1000) return null;
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  const old = parseNum(o.oldPrice);
  return {
    market, title, brand: String(o.brand || '').trim().slice(0, 60),
    price: Math.round(price * 100) / 100,
    oldPrice: old && old > price ? Math.round(old * 100) / 100 : null,
    size: String(o.size || '').trim().slice(0, 40),
    validFrom: iso.test(o.validFrom) ? o.validFrom : null,
    validTo: iso.test(o.validTo) ? o.validTo : null,
    keywords: Array.isArray(o.keywords) ? o.keywords.map((k) => String(k).toLowerCase().slice(0, 40)).slice(0, 6) : []
  };
}
function offerId(o) { return (o.market + '-' + slug(o.title) + '-' + (o.validTo || 'offen')).slice(0, 180); }

// Shrink each picture to at most 1568 px on the long side (the size Claude reads
// best at) and send it as JPEG, so a full-resolution screenshot costs less.
function imageToBase64(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 1568 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * scale);
      c.height = Math.round(img.naturalHeight * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', 0.85).split(',')[1]);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('image')); };
    img.src = url;
  });
}

const OFFER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['offers'],
  properties: {
    offers: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'brand', 'price', 'oldPrice', 'size', 'validFrom', 'validTo', 'keywords'],
        properties: {
          title: { type: 'string' },
          brand: { type: 'string' },
          price: { type: 'number' },
          oldPrice: { type: 'number' },
          size: { type: 'string' },
          validFrom: { type: 'string' },
          validTo: { type: 'string' },
          keywords: { type: 'array', items: { type: 'string' } }
        }
      }
    }
  }
};

async function readFlyer() {
  const status = $('#flyerStatus');
  let files = Array.from($('#flyerFiles').files || []);
  const market = $('#flyerMarket').value;
  status.classList.remove('err');
  const fail = (msg) => { status.textContent = msg; status.classList.add('err'); };
  if (!files.length) { fail('Wähle zuerst ein oder mehrere Prospekt-Bilder aus.'); return; }
  if (files.length > 10) { files = files.slice(0, 10); toast('Es werden die ersten 10 Bilder ausgelesen.'); }
  const key = getApiKey();
  if (!key && !S.store.isDemo) { fail('Trag zuerst unter Einstellungen einen API-Schlüssel ein.'); return; }
  const btn = $('#flyerRead');
  btn.disabled = true;
  status.textContent = 'Claude liest den Prospekt. Das dauert meist 20–60 Sekunden …';
  const t = today();
  const prompt = 'Die Bilder zeigen Seiten aus dem aktuellen Wochenprospekt von ' + MARKETS[market].name + ' (Deutschland). Heute ist ' + t + ' (' + fmtDay(t) + ').\n' +
    'Lies jedes Lebensmittel-, Getränke- und Drogerie-Angebot aus, das klar lesbar ist. Lass Non-Food-Aktionsware wie Kleidung, Werkzeug oder Möbel weg. Erfinde nichts, was nicht auf den Bildern steht.\n' +
    'Felder: title = Produktname wie im Prospekt, ohne Marke. brand = Marke oder "". price = Angebotspreis in Euro. oldPrice = Normalpreis, 0 wenn keiner angegeben ist. ' +
    'size = Packungsgröße wie "500 g" oder "". validFrom und validTo = Datum als YYYY-MM-DD oder "" wenn unbekannt. ' +
    'keywords = 1 bis 4 allgemeine deutsche Wörter für die Produktart in Kleinschreibung, z. B. ["milch","vollmilch"] oder ["hähnchen","hähnchenbrust"], damit man das Angebot auf einer Einkaufsliste wiederfindet.\n' +
    'Steht nur ein Wochentag da (z. B. "ab Montag"), rechne das Datum ab heute. Ist kein Ende angegeben, gilt das Angebot bis zum folgenden Samstag.';
  try {
    let raw;
    if (S.store.isDemo) {
      await new Promise((r) => setTimeout(r, 600));
      raw = [{ title: 'Bananen (Demo)', brand: '', price: 1.11, oldPrice: 1.49, size: '1 kg', validFrom: '', validTo: '', keywords: ['banane', 'bananen'] }];
    } else {
      const images = await Promise.all(files.map(imageToBase64));
      const { Anthropic } = await import('./vendor/anthropic.js');
      const client = new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true });
      try {
        const msg = await client.beta.messages.create({
          model: OFFER_MODEL,
          max_tokens: 16000,
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          output_config: { effort: 'medium', format: { type: 'json_schema', schema: OFFER_SCHEMA } },
          messages: [{
            role: 'user',
            content: images.map((data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } }))
              .concat([{ type: 'text', text: prompt }])
          }]
        });
        if (msg.stop_reason === 'refusal') { fail('Claude hat diese Bilder nicht ausgelesen. Versuche andere Ausschnitte.'); return; }
        if (msg.stop_reason === 'max_tokens') { fail('Zu viele Angebote auf einmal. Lies weniger Bilder pro Durchgang aus.'); return; }
        const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
        raw = JSON.parse(text).offers;
      } catch (e) {
        if (e instanceof Anthropic.AuthenticationError) fail('Der API-Schlüssel wurde abgelehnt. Prüfe ihn unter Einstellungen.');
        else if (e instanceof Anthropic.PermissionDeniedError) fail('Dein API-Konto darf dieses Modell nicht nutzen oder hat kein Guthaben.');
        else if (e instanceof Anthropic.RateLimitError) fail('Gerade zu viele Anfragen. Versuch es in ein paar Minuten noch einmal.');
        else if (e instanceof Anthropic.BadRequestError) fail('Die Anfrage wurde abgelehnt: ' + (e.message || '').slice(0, 160));
        else if (e instanceof Anthropic.APIConnectionError) fail('Keine Verbindung zu Claude. Prüfe dein Internet.');
        else if (e instanceof Anthropic.APIError) fail('Claude ist gerade nicht erreichbar. Bitte später noch einmal versuchen.');
        else if (e instanceof SyntaxError) fail('Die Antwort ließ sich nicht auswerten. Bitte noch einmal versuchen.');
        else throw e;
        return;
      }
    }
    S.importPreview = (Array.isArray(raw) ? raw : []).map((o) => normalizeOffer(o, market)).filter(Boolean);
    S.importMarket = market;
    status.textContent = '';
    renderImportPreview();
  } catch (e) {
    console.warn(e);
    fail(e && e.message === 'image' ? 'Ein Bild ließ sich nicht öffnen. Nimm JPG, PNG oder WebP.' : 'Das Auslesen hat nicht geklappt. Bitte noch einmal versuchen.');
  } finally {
    btn.disabled = false;
  }
}

function saveImport() {
  const p = S.importPreview || [];
  const picked = p.filter((o, i) => { const cb = document.querySelector('[data-prev="' + i + '"]'); return cb && cb.checked; });
  if (!picked.length) { toast('Nichts ausgewählt.'); return; }
  const market = S.importMarket;
  const now = Date.now();
  const ops = picked.map((o) => ({ op: 'set', coll: 'offers', id: offerId(o), data: Object.assign({}, o, { source: 'foto', addedBy: S.me.uid, createdAt: now }) }));
  if (S.isAdmin) S.offers.filter((o) => o.market === market && o._state === 'expired').forEach((o) => ops.push({ op: 'delete', coll: 'offers', id: o.id }));
  ops.push({ op: 'set', coll: 'meta', id: 'offers', data: { updatedAt: now, by: S.me.uid } });
  write(() => S.store.batch(ops));
  S.importPreview = null; $('#flyerFiles').value = '';
  renderImportPreview();
  S.offerFilter = 'match';
  toast(picked.length + ' Angebote von ' + MARKETS[market].name + ' gespeichert.');
  render();
}

/* ---------- Events ---------- */

document.addEventListener('click', (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  const act = t.getAttribute('data-act');

  if (t.hasAttribute('data-view')) { setView(t.getAttribute('data-view')); return; }
  if (t.hasAttribute('data-list')) {
    S.listId = t.getAttribute('data-list');
    try { localStorage.setItem('ez-list', S.listId); } catch (err) { }
    render();
    return;
  }
  if (t.hasAttribute('data-theme-set')) { setTheme(t.getAttribute('data-theme-set')); return; }
  if (t.hasAttribute('data-auth-mode')) { setAuthMode(t.getAttribute('data-auth-mode')); return; }
  if (t.hasAttribute('data-suggest')) {
    const p = parseEntry($('#addInput').value);
    addItem((p.qty != null ? p.qty + ' ' + (p.unit || '') + ' ' : '') + t.getAttribute('data-suggest'));
    $('#addInput').value = ''; $('#suggest').hidden = true; $('#addInput').focus();
    return;
  }
  if (t.hasAttribute('data-offer-filter')) { S.offerFilter = t.getAttribute('data-offer-filter'); renderOffers(); return; }
  if (t.hasAttribute('data-move')) {
    const l = listById(t.getAttribute('data-move'));
    if (!canEditList(l)) return;
    const order = catOrderOf(l);
    const i = order.indexOf(t.getAttribute('data-cat')), j = i + Number(t.getAttribute('data-dir'));
    if (i < 0 || j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    write(() => S.store.update(listColl(l), l.id, { catOrder: order }));
    return;
  }
  if (t.hasAttribute('data-del-list')) {
    const dl = S.lists.find((x) => x.id === t.getAttribute('data-del-list'));
    if (dl) arm(t, 'Mit allen Artikeln löschen?', () => deleteList(dl));
    return;
  }

  const row = t.closest('.item');
  if (act === 'toggle' && row) { if (S.canWrite) toggleItem(row.getAttribute('data-id')); return; }
  if (act === 'edit' && row) { openSheet(row.getAttribute('data-id')); return; }
  if (act === 'clear-done') { const cl = currentList(); if (cl) arm(t, 'Wirklich entfernen?', () => clearDone(cl.id)); return; }
  if (act === 'new-list') { openNewList(); return; }
  if (act === 'quick-lists') {
    const base = S.lists.reduce((m, l) => Math.max(m, l.order || 0), 0);
    write(() => S.store.batch(OFFER_MARKETS.map((m, i) => ({
      op: 'set', coll: 'lists', id: m,
      data: { name: MARKETS[m].name, market: m, order: base + i + 1, catOrder: DEFAULT_ORDER.slice(), createdAt: Date.now(), createdBy: S.me.uid }
    }))));
    S.listId = 'lidl';
    return;
  }
  if (act === 'offer-add') {
    const o = S.offers.find((x) => x.id === t.getAttribute('data-offer'));
    if (!o) return;
    const target = S.lists.find((x) => x.market === o.market) || currentList();
    if (target) addItem(o.title, { list: target, note: 'Angebot ' + euro.format(o.price) + ' bei ' + mk(o.market).name });
    else toast('Lege zuerst eine Liste an.');
    return;
  }
  if (act === 'access-add') {
    const e = $('#accessEmail').value.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) { toast('Bitte eine gültige E-Mail-Adresse eingeben.'); return; }
    if (e === (S.me.email || '').toLowerCase()) { toast('Du hast als Admin ohnehin Zugang.'); return; }
    const emails = (S.access.emails || []).filter((x) => x !== e).concat([e]);
    write(() => S.store.set('config', 'access', { emails, updatedAt: Date.now() }))
      .then((ok) => { if (ok) toast(e + ' ist freigeschaltet.'); });
    $('#accessEmail').value = '';
    return;
  }
  if (t.hasAttribute('data-access-remove')) {
    const e = t.getAttribute('data-access-remove');
    arm(t, 'Wirklich?', () => {
      const ops = [{ op: 'set', coll: 'config', id: 'access', data: { emails: (S.access.emails || []).filter((x) => x !== e), updatedAt: Date.now() } }];
      Object.keys(S.members).forEach((uid) => { if (S.members[uid].email === e) ops.push({ op: 'delete', coll: 'members', id: uid }); });
      write(() => S.store.batch(ops)).then((ok) => { if (ok) toast(e + ' hat keinen Zugang mehr.'); });
    });
    return;
  }
  if (t.hasAttribute('data-cal-day')) {
    S.cal.sel = t.getAttribute('data-cal-day');
    S.cal.month = S.cal.sel.slice(0, 7);
    render();
    return;
  }
  if (t.hasAttribute('data-cal-nav')) {
    const [cy, cm] = S.cal.month.split('-').map(Number);
    const d = new Date(cy, cm - 1 + Number(t.getAttribute('data-cal-nav')), 1, 12);
    S.cal.month = isoOf(d).slice(0, 7);
    render();
    return;
  }
  if (act === 'cal-today') { S.cal.sel = today(); S.cal.month = S.cal.sel.slice(0, 7); render(); return; }
  if (act === 'ev-new') { openEvent(null, S.cal.sel < today() ? today() : S.cal.sel); return; }
  const evRowEl = t.closest('.evrow');
  if (evRowEl && (act === 'ev-toggle' || act === 'ev-edit')) {
    const ev = findEvent(evRowEl.getAttribute('data-ev'));
    if (!ev) return;
    if (act === 'ev-toggle') { if (S.canWrite) toggleEvent(ev, evRowEl.getAttribute('data-day')); }
    else openEvent(ev, evRowEl.getAttribute('data-day'));
    return;
  }
  if (t.hasAttribute('data-open-list')) {
    S.listId = t.getAttribute('data-open-list');
    try { localStorage.setItem('ez-list', S.listId); } catch (err) { }
    setView('list');
    return;
  }
  if (t.hasAttribute('data-preset') && S.evEdit) {
    const [title, kind] = t.getAttribute('data-preset').split('|');
    $('#evTitle').value = title;
    S.evEdit.kind = kind;
    updateEvForm();
    return;
  }
  if (t.hasAttribute('data-kind') && S.evEdit) { S.evEdit.kind = t.getAttribute('data-kind'); updateEvForm(); return; }
  if (t.hasAttribute('data-evvis') && S.evEdit) { S.evEdit.vis = t.getAttribute('data-evvis'); updateEvForm(); return; }
  if (t.hasAttribute('data-wd') && S.evEdit) {
    const wd = +t.getAttribute('data-wd');
    if (S.evEdit.days.has(wd)) S.evEdit.days.delete(wd); else S.evEdit.days.add(wd);
    updateEvForm();
    return;
  }
  if (act === 'push-on') { enablePush(); return; }
  if (act === 'push-off') { disablePush(); return; }
  if (act === 'push-test') { testPush(); return; }
  if (act === 'import-save') { saveImport(); return; }
  if (act === 'import-cancel') { S.importPreview = null; renderImportPreview(); return; }
  if (act === 'clear-history') {
    arm(t, 'Wirklich alle löschen?', () => {
      write(() => S.store.batch(S.history.map((h) => ({ op: 'delete', coll: 'history', id: h.id }))))
        .then((ok) => { if (ok) toast('Gelernte Artikel gelöscht.'); });
    });
    return;
  }
  if (act === 'prune-offers') {
    const ex = S.offers.filter((x) => x._state === 'expired');
    write(() => S.store.batch(ex.map((x) => ({ op: 'delete', coll: 'offers', id: x.id }))))
      .then((ok) => { if (ok) toast(ex.length + ' abgelaufene Angebote entfernt.'); });
  }
});

$('#addForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!S.canWrite) return;
  const v = $('#addInput').value;
  if (!v.trim()) return;
  addItem(v);
  $('#addInput').value = '';
  $('#suggest').hidden = true;
});
$('#addInput').addEventListener('input', renderSuggest);
$('#addInput').addEventListener('focus', renderSuggest);
$('#addInput').addEventListener('blur', () => { setTimeout(() => { $('#suggest').hidden = true; }, 150); });
$('#offerSearch').addEventListener('input', renderOffers);

$('#settingsBody').addEventListener('change', (e) => {
  const t = e.target;
  if (t.hasAttribute('data-lname')) {
    const v = t.value.trim(), l = listById(t.getAttribute('data-lname'));
    if (v && canEditList(l)) write(() => S.store.update(listColl(l), l.id, { name: v }));
  }
  if (t.hasAttribute('data-lmarket')) {
    const l = listById(t.getAttribute('data-lmarket')), m = t.value;
    if (canEditList(l)) write(() => S.store.update(listColl(l), l.id, { market: m }));
  }
  if (t.hasAttribute('data-myname')) {
    const v = t.value.trim().slice(0, 40);
    if (v) write(() => S.store.set('members', S.me.uid, { name: v, color: person(S.me.uid).color, email: (S.me.email || '').toLowerCase() }));
  }
});
$('#settingsBody').addEventListener('focusout', () => {
  setTimeout(() => { if (S.settingsStale) renderSettings(); }, 0);
});

$('#eSave').addEventListener('click', saveSheet);
$('#evSave').addEventListener('click', saveEvent);
$('#evCancel').addEventListener('click', closeEvent);
$('#evSheet').addEventListener('input', () => { if (S.evEdit) updateEvForm(); });
$('#evSheet').addEventListener('change', (e) => {
  if (!S.evEdit) return;
  // A new weekly entry follows the chosen start day until days are picked by hand.
  if (e.target.id === 'evDate' && $('#evDate').value && S.evEdit.days.size <= 1) S.evEdit.days = new Set([isoWeekday($('#evDate').value)]);
  updateEvForm();
});
$('#evDelete').addEventListener('click', () => {
  const f = S.evEdit;
  const ev = f && findEvent(f.id);
  if (!ev) return;
  arm($('#evDelete'), 'Wirklich löschen?', () => {
    closeEvent();
    write(() => S.store.remove(evColl(ev), ev.id)).then((ok) => { if (ok) toast('„' + ev.title + '“ gelöscht.'); });
  });
});
$('#evSkip').addEventListener('click', () => {
  const f = S.evEdit;
  const ev = f && findEvent(f.id);
  if (!ev) return;
  closeEvent();
  write(() => S.store.update(evColl(ev), ev.id, { ['skip.' + f.day]: true, updatedAt: Date.now() }))
    .then((ok) => { if (ok) toast('Am ' + dayShort.format(parseIso(f.day)) + ' ausgelassen.'); });
});
$('#nlCancel').addEventListener('click', closeNewList);
$('#nlCreate').addEventListener('click', submitNewList);
$('#nlName').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submitNewList(); } });
document.querySelectorAll('[data-vis]').forEach((b) => b.addEventListener('click', () => { if (!b.disabled) setNewListVis(b.getAttribute('data-vis')); }));
$('#eCancel').addEventListener('click', closeSheet);
$('#backdrop').addEventListener('click', () => { closeSheet(); closeNewList(); closeEvent(); });
$('#eDelete').addEventListener('click', () => {
  const id = S.editing;
  arm($('#eDelete'), 'Wirklich löschen?', () => {
    closeSheet();
    const it = S.items.find((i) => i.id === id);
    if (it) write(() => S.store.remove(itemColl(it), id));
  });
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (S.editing) closeSheet();
  if (!$('#newListSheet').hidden) closeNewList();
  if (S.evEdit) closeEvent();
});

$('#flyerRead').addEventListener('click', readFlyer);
$('#manualForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const o = normalizeOffer({
    title: $('#mTitle').value, price: $('#mPrice').value, oldPrice: $('#mOld').value,
    validTo: $('#mTo').value || null, keywords: []
  }, $('#mMarket').value);
  if (!o) { toast('Bitte Produkt und Preis angeben.'); return; }
  const now = Date.now();
  write(() => S.store.batch([
    { op: 'set', coll: 'offers', id: offerId(o), data: Object.assign(o, { source: 'manuell', addedBy: S.me.uid, createdAt: now }) },
    { op: 'set', coll: 'meta', id: 'offers', data: { updatedAt: now, by: S.me.uid } }
  ]));
  e.target.reset();
  toast('Angebot gespeichert.');
});

$('#apiKeySave').addEventListener('click', () => {
  const v = $('#apiKey').value.trim();
  try {
    if (v) localStorage.setItem('ez-anthropic-key', v); else localStorage.removeItem('ez-anthropic-key');
  } catch (e) { toast('Konnte den Schlüssel auf diesem Gerät nicht speichern.'); return; }
  $('#apiKey').value = '';
  toast(v ? 'Schlüssel gespeichert.' : 'Schlüssel entfernt.');
  render();
});
$('#logout').addEventListener('click', () => { S.store.auth.signOut(); });
$('#checkUpdate').addEventListener('click', async () => {
  const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
  if (!reg) { location.reload(); return; }
  await reg.update().catch(() => { });
  if (reg.waiting) { reg.waiting.postMessage('skip-waiting'); toast('Update wird geladen …'); }
  else toast('Du hast die neueste Version.');
});

window.addEventListener('online', render);
window.addEventListener('offline', render);
setInterval(() => {
  // Offers expire at midnight; refresh their state without touching the store.
  S.offers.forEach(prepOffer);
  render();
}, 5 * 60 * 1000);

/* ---------- Static selects ---------- */

const marketOpts = OFFER_MARKETS.map((m) => '<option value="' + m + '">' + MARKETS[m].name + '</option>').join('');
$('#flyerMarket').innerHTML = marketOpts;
$('#mMarket').innerHTML = marketOpts;
$('#flyerLinks').innerHTML = OFFER_MARKETS.map((m) => '<a href="' + MARKETS[m].url + '" target="_blank" rel="noopener">Prospekt ' + MARKETS[m].name + ' ↗</a>').join('');

/* ---------- Login ---------- */

const AUTH_ERRORS = {
  'auth/invalid-credential': 'E-Mail oder Passwort stimmt nicht.',
  'auth/wrong-password': 'E-Mail oder Passwort stimmt nicht.',
  'auth/user-not-found': 'Zu dieser E-Mail gibt es noch kein Konto.',
  'auth/email-already-in-use': 'Für diese E-Mail gibt es schon ein Konto. Melde dich an.',
  'auth/weak-password': 'Das Passwort braucht mindestens 6 Zeichen.',
  'auth/invalid-email': 'Diese E-Mail-Adresse sieht nicht richtig aus.',
  'auth/missing-password': 'Bitte gib ein Passwort ein.',
  'auth/too-many-requests': 'Zu viele Versuche. Warte ein paar Minuten.',
  'auth/network-request-failed': 'Keine Verbindung. Prüfe dein Internet.',
  'auth/operation-not-allowed': 'Die Anmeldung mit E-Mail ist in Firebase noch nicht eingeschaltet.'
};
function authError(e) { return AUTH_ERRORS[e && e.code] || 'Das hat nicht geklappt. Bitte noch einmal versuchen.'; }

function setAuthMode(mode) {
  S.authMode = mode;
  const up = mode === 'signup';
  $('#authTitle').textContent = up ? 'Konto erstellen' : 'Anmelden';
  $('#authIntro').textContent = up ? 'Jede Person bekommt ein eigenes Konto. So sieht man, wer was eingetragen hat.' : 'Melde dich an, um eure gemeinsamen Listen zu sehen.';
  $('#authNameField').hidden = !up;
  $('#authSubmit').textContent = up ? 'Konto erstellen' : 'Anmelden';
  $('#authPass').setAttribute('autocomplete', up ? 'new-password' : 'current-password');
  $('#authSwitch').innerHTML = up
    ? '<span>Schon ein Konto?</span><button type="button" data-auth-mode="signin">Anmelden</button>'
    : '<span>Noch kein Konto?</span><button type="button" data-auth-mode="signup">Konto erstellen</button>';
  $('#authErr').textContent = '';
}

$('#authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('#authEmail').value.trim(), pass = $('#authPass').value, name = $('#authName').value.trim();
  const btn = $('#authSubmit');
  $('#authErr').textContent = '';
  if (S.authMode === 'signup' && !name) { $('#authErr').textContent = 'Bitte gib deinen Vornamen ein.'; return; }
  btn.disabled = true;
  try {
    if (S.authMode === 'signup') {
      try { localStorage.setItem('ez-pending-name', name); } catch (err) { }
      await S.store.auth.signUp(name, email, pass);
    } else {
      await S.store.auth.signIn(email, pass);
    }
  } catch (err) {
    $('#authErr').textContent = authError(err);
  } finally {
    btn.disabled = false;
  }
});
$('#authReset').addEventListener('click', async () => {
  const email = $('#authEmail').value.trim();
  if (!email) { $('#authErr').textContent = 'Gib oben deine E-Mail ein, dann schicken wir dir einen Link.'; return; }
  try { await S.store.auth.resetPassword(email); toast('Link zum Zurücksetzen ist unterwegs.'); }
  catch (err) { $('#authErr').textContent = authError(err); }
});
$('#verifyDone').addEventListener('click', async () => {
  const u = await S.store.auth.refresh().catch(() => null);
  if (u && u.emailVerified) onUser(u);
  else toast('Noch nicht bestätigt. Tippe zuerst auf den Link in der E-Mail.');
});
$('#verifyResend').addEventListener('click', () => {
  S.store.auth.sendVerification().then(() => toast('E-Mail ist unterwegs.'), (err) => toast(authError(err)));
});
$('#verifyLogout').addEventListener('click', () => S.store.auth.signOut());

/* ---------- Boot ---------- */

function gate(title, html) {
  showOnly('gate');
  $('#view-gate').innerHTML = '<div class="empty" style="max-width:460px"><h2>' + esc(title) + '</h2>' + html + '</div>';
}

function onErr(e) {
  console.warn(e);
  if (e && e.code === 'permission-denied') { S.canWrite = false; S.loaded = true; }
  S.live = false;
  render();
}

function subscribe() {
  const got = {};
  const mark = (k, meta) => {
    got[k] = true;
    if (got.lists && got.items) S.loaded = true;
    if (k === 'items') { S.live = !meta.fromCache; S.pending = meta.pending; }
  };
  const pickList = () => {
    if (S.lists.find((l) => l.id === S.listId)) return;
    let remembered = null;
    try { remembered = localStorage.getItem('ez-list'); } catch (e) { }
    S.listId = (S.lists.find((l) => l.id === remembered) || S.lists[0] || {}).id || null;
  };
  const itemsChanged = () => {
    mergeData(); render();
    if (S.editing && !S.items.find((i) => i.id === S.editing)) { closeSheet(); toast('Der Artikel wurde gerade gelöscht.'); }
  };
  S.unsubs.push(S.store.listen('lists', (docs, meta) => {
    S.shared.lists = docs;
    mergeData(); pickList();
    mark('lists', meta); render();
  }, onErr));
  S.unsubs.push(S.store.listen('items', (docs, meta) => {
    S.shared.items = docs;
    mark('items', meta); itemsChanged();
  }, onErr));
  S.unsubs.push(S.store.listen(privColl('lists'), (docs) => {
    S.priv.lists = docs.map((d) => Object.assign(d, { _priv: true }));
    mergeData(); pickList(); render();
  }, onErr));
  const eventsChanged = () => {
    mergeData(); render();
    if (S.evEdit && S.evEdit.id && !findEvent(S.evEdit.id)) { closeEvent(); toast('Der Termin wurde gerade gelöscht.'); }
  };
  S.unsubs.push(S.store.listen('events', (docs) => { S.shared.events = docs; eventsChanged(); }, onErr));
  S.unsubs.push(S.store.listen(privColl('events'), (docs) => {
    S.priv.events = docs.map((d) => Object.assign(d, { _priv: true }));
    eventsChanged();
  }, onErr));
  S.unsubs.push(S.store.listenDoc('config', 'push', (d) => { S.push = d; render(); }, onErr));
  S.unsubs.push(S.store.listen(privColl('items'), (docs) => {
    S.priv.items = docs.map((d) => Object.assign(d, { _priv: true }));
    itemsChanged();
  }, onErr));
  S.unsubs.push(S.store.listen('history', (docs) => {
    S.history = docs;
    S.histMap = new Map();
    S.history.forEach((h) => S.histMap.set(fold(h.name), h));
  }, onErr));
  S.unsubs.push(S.store.listen('offers', (docs) => { S.offers = docs.map(prepOffer); render(); }, onErr));
  S.unsubs.push(S.store.listen('members', (docs) => {
    S.members = {};
    docs.forEach((d) => { S.members[d.id] = d; });
    // First visit of this person: introduce them to the household.
    const myEmail = (S.me && S.me.email || '').toLowerCase();
    if (S.me && !S.members[S.me.uid] && S.canWrite) {
      let name = S.me.name;
      try { name = name || localStorage.getItem('ez-pending-name') || ''; } catch (e) { }
      name = name || myEmail.split('@')[0];
      write(() => S.store.set('members', S.me.uid, { name: name.slice(0, 40), color: personColor(S.me.uid), email: myEmail }));
    } else if (S.me && S.members[S.me.uid] && S.members[S.me.uid].email !== myEmail && S.canWrite) {
      write(() => S.store.update('members', S.me.uid, { email: myEmail }));
    }
    render();
  }, onErr));
  S.unsubs.push(S.store.listenDoc('meta', 'offers', (d) => { S.offersMeta = d; render(); }, onErr));
  S.unsubs.push(S.store.listenDoc('config', 'access', (d) => { S.access = d || { emails: [] }; render(); }, onErr));
}

function stopApp() {
  S.unsubs.forEach((u) => { try { u(); } catch (e) { } });
  S.unsubs = [];
  Object.assign(S, { started: false, loaded: false, canWrite: true, isAdmin: false, access: { emails: [] }, live: false, lists: [], items: [], shared: { lists: [], items: [], events: [] }, priv: { lists: [], items: [], events: [] }, events: [], push: null, pushOn: false, history: [], offers: [], members: {}, offersMeta: null });
}

async function isAdminEmail(email) {
  if (!email || !adminEmailHash || !(window.crypto && crypto.subtle)) return false;
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email.trim().toLowerCase()));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('') === adminEmailHash;
}

function onUser(u) {
  if (!u) {
    stopApp();
    S.me = null;
    setAuthMode(S.authMode);
    showOnly('auth');
    return;
  }
  if (!u.emailVerified) {
    stopApp();
    S.me = u;
    $('#verifyEmail').textContent = u.email;
    showOnly('verify');
    return;
  }
  if (S.started && S.me && S.me.uid === u.uid) return;
  stopApp();
  S.me = u;
  S.started = true;
  isAdminEmail(u.email).then((a) => { S.isAdmin = a || S.store.isDemo; render(); });
  subscribe();
  S.store.getUserPrefs(u.uid).then((p) => {
    const t = p && p.theme;
    if (t && t !== loadTheme()) { applyTheme(t); try { localStorage.setItem('ez-theme', t); } catch (e) { } }
  }, () => { });
  setView(location.hash === '#kalender' ? 'calendar' : 'list');
  refreshPush();
}

function openFromLink(url) {
  if (String(url).indexOf('#kalender') >= 0 && S.started) {
    S.cal.sel = today(); S.cal.month = S.cal.sel.slice(0, 7);
    setView('calendar');
  }
}
window.addEventListener('hashchange', () => openFromLink(location.hash));
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => { if (e.data && e.data.type === 'open') openFromLink(e.data.url); });
}

async function boot() {
  applyTheme(loadTheme());
  const demo = location.hash === '#demo';
  const config = demo ? 'demo' : firebaseConfig;
  $('#demoBar').hidden = !demo;
  if (!config) {
    gate('Noch nicht eingerichtet', '<p>Für die Synchronisierung fehlt noch das Firebase-Projekt. Die Anleitung steht in der README im Ordner <code>einkaufsliste</code>.</p><p><a href="#demo" onclick="setTimeout(function(){location.reload()},0)">Demo ansehen</a></p>');
    return;
  }
  try {
    S.store = await createStore(config);
  } catch (e) {
    console.error(e);
    gate('Start fehlgeschlagen', '<p>Die App konnte nicht geladen werden. Prüfe deine Verbindung und öffne sie erneut.</p>');
    return;
  }
  S.store.auth.onChange(onUser);
}

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch(() => { });
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading) return;
    reloading = true;
    location.reload();
  });
}

boot();
