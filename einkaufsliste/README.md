# Einkaufszettel

Eine gemeinsame Einkaufsliste als installierbare App für Android und iPhone.
Sie öffnet sich in einem eigenen Fenster ohne Browserleiste und synchronisiert
zwei Handys live. Es gibt eigene Listen für Lidl, Aldi Nord und Rewe. Artikel,
die gerade irgendwo im Angebot sind, bekommen ein gelbes Preisschild.

- **App:** https://maltematthiesenai-del.github.io/public-apis/einkaufsliste/
- **Demo ohne Konto:** dieselbe Adresse mit `#demo` am Ende

## Aufbau

| Datei | Aufgabe |
| --- | --- |
| `index.html`, `styles.css` | Oberfläche |
| `app.js` | Bedienung, Anzeige, Anmeldung, Prospekte auslesen |
| `core.js` | Reine Logik: Eingaben verstehen, Gänge zuordnen, Angebote zuordnen |
| `store.js` | Firebase (Login + Firestore) oder Demo-Speicher |
| `config.js` | Firebase-Zugangsdaten dieses Haushalts |
| `firestore.rules` | Wer lesen und schreiben darf |
| `server/notify.mjs` | Erinnerungsdienst (läuft stündlich in GitHub Actions) |
| `sw.js`, `manifest.webmanifest`, `icons/` | Installation als App |
| `vendor/` | Firebase 12.19.0 und Anthropic SDK 0.133.0, gebündelt mit esbuild |
| `claude-artifact.html` | Frühere Fassung als Claude-Artifact |

## Einrichtung (einmalig, ca. 15 Minuten)

1. Auf <https://console.firebase.google.com> ein Projekt anlegen, z. B.
   „einkaufszettel“. Google Analytics wird nicht gebraucht.
2. **Authentication** → *Los geht's* → Anbieter **E-Mail/Passwort** aktivieren.
3. **Firestore Database** → *Datenbank erstellen* → Standort `europe-west3
   (Frankfurt)` → *Produktionsmodus*.
4. Firestore → Reiter **Regeln**: den Inhalt von `firestore.rules` einfügen,
   die beiden Beispieladressen durch eure echten E-Mail-Adressen ersetzen,
   **Veröffentlichen**.
5. **Authentication → Einstellungen → Autorisierte Domains**:
   `maltematthiesenai-del.github.io` hinzufügen.
6. Projektübersicht → **Web-App hinzufügen** (`</>`) → Name eingeben →
   das angezeigte `firebaseConfig`-Objekt in `config.js` eintragen.
7. Den Ordner auf den Branch bringen, von dem GitHub Pages ausliefert (`master`).

## Auf dem Handy installieren

- **Android (Chrome):** Adresse öffnen → Menü ⋮ → **App installieren**.
- **iPhone (Safari):** Adresse öffnen → Teilen → **Zum Home-Bildschirm**.

Danach startet die App wie jede andere App vom Startbildschirm aus.
Jede Person erstellt beim ersten Start ein eigenes Konto und bestätigt ihre
E-Mail. Danach sieht sie die gemeinsamen Listen.

## Rechte und private Listen

Ein Admin bestimmt alles. Wer sonst hinein darf, schaltet der Admin unter
Einstellungen → Zugang per E-Mail frei. Durchgesetzt wird das in
`firestore.rules`.

Jede Person kann außerdem **private Listen** anlegen („+ Liste“ → „Nur ich“).
Sie liegen unter `households/main/private/<Konto-ID>/` und sind nur für diese
Person lesbar, auch nicht für den Admin. Artikel aus privaten Listen fließen
nicht in die gemeinsamen Vorschläge ein.

## Kalender

Im Reiter **Kalender** stehen Einkäufe, Putzen, Müll und alles andere.
Einträge lassen sich für jeden Tag einzeln abhaken („erledigt von …“) und
wiederholen: täglich, wöchentlich an bestimmten Tagen (z. B. „jeden Sonntag“
oder „alle 2 Wochen dienstags“) oder monatlich, auf Wunsch mit Enddatum.
Einzelne Tage einer Serie lassen sich auslassen. Ein Einkaufs-Termin kann auf
eine Einkaufsliste verweisen. Termine sind gemeinsam oder privat („Nur ich“),
wie Listen.

Daten: `households/main/events/<id>` (gemeinsam) und
`households/main/private/<Konto-ID>/events/<id>` (privat). Erledigtes steht im
Feld `done` als `{ "2026-12-06": "<Konto-ID>" }`, ausgelassene Tage in `skip`.
Die Logik der Wiederholungen liegt in `core.js` (`occursOn`) und wird von App
und Erinnerungsdienst gemeinsam benutzt.

## Erinnerungen

Für Termine mit „Erinnern“ kommt eine Benachrichtigung **am Vortag ab 18 Uhr**
und **am Tag selbst ab 7 Uhr** (deutsche Zeit), auch bei geschlossener App.
Jede Person schaltet das pro Gerät ein: Einstellungen → Erinnerungen. Auf dem
iPhone geht das nur in der installierten App (ab iOS 16.4).

So funktioniert es: Der Workflow `.github/workflows/einkaufsliste-erinnerungen.yml`
startet stündlich `server/notify.mjs`. Das Skript liest die Termine mit einem
Firebase-Dienstkonto, prüft, was fällig ist, und schickt Web-Push-Nachrichten
an die registrierten Geräte. Jede Erinnerung geht höchstens einmal am Tag
raus, auch wenn ein Lauf verspätet startet. GitHub-Zeitpläne können sich um
einige Minuten bis zu einer Stunde verschieben. Das öffentliche Actions-Log
enthält nur Zahlen, keine Termine.

### Erinnerungen einrichten (einmalig, am Computer)

1. **Schlüssel holen:** Firebase-Konsole → Zahnrad → *Projekteinstellungen* →
   Reiter *Dienstkonten* → *Neuen privaten Schlüssel generieren*. Es wird eine
   JSON-Datei heruntergeladen.
2. **In GitHub hinterlegen:** Repository → *Settings* → *Secrets and variables*
   → *Actions* → *New repository secret*. Name: `FIREBASE_SERVICE_ACCOUNT`,
   Wert: der **gesamte Inhalt** der JSON-Datei. Danach die Datei löschen.
3. **Actions freigeben:** Reiter *Actions* öffnen. Erscheint dort der Hinweis,
   dass Workflows in diesem Fork nicht laufen, auf *I understand my workflows,
   go ahead and enable them* klicken.
4. **Einmal starten:** *Actions* → *Einkaufsliste – Erinnerungen* → *Run
   workflow*. Der erste Lauf erzeugt die Schlüssel für Web-Push.
5. **In der App einschalten:** Einstellungen → Erinnerungen → *Erinnerungen
   einschalten* und die Nachfrage des Handys erlauben.
6. **Testen:** *Run workflow* mit Haken bei *Testnachricht* schickt sofort eine
   Nachricht an alle eingeschalteten Geräte.

Der Schlüssel aus Schritt 1 erlaubt vollen Zugriff auf das Firebase-Projekt.
Er gehört nur in das GitHub-Secret, nie in eine Datei im Repository.

GitHub hält Zeitpläne in öffentlichen Repositories an, wenn dort 60 Tage lang
nichts passiert. Vorher kommt eine E-Mail von GitHub; dann unter *Actions* den
Workflow wieder einschalten.

## Angebote

Die Märkte bieten keine offene Schnittstelle für ihre Angebote an. Angebote
kommen deshalb auf zwei Wegen in die App:

1. **Prospekt-Screenshots auslesen:** Claude erkennt die Angebote auf den
   Bildern, man prüft sie und übernimmt sie. Dafür braucht die App einen
   API-Schlüssel von <https://console.anthropic.com>, den man unter
   Einstellungen einträgt. Er bleibt nur auf dem eigenen Gerät gespeichert.
   Ein Prospekt kostet etwa 5–15 Cent.
2. **Von Hand** eintragen.

Ein Artikel gilt als „im Angebot“, wenn das letzte Wort seines Namens mit dem
Kopfwort eines Angebots zusammenpasst. Im Deutschen steht das Grundwort eines
zusammengesetzten Worts am Ende: „Milch“ findet „Vollmilch“, aber „Butter“
findet nicht „Butterkekse“.

## Warum der Ordner `einkaufsliste` heißt

Die App lag zuerst unter `…/einkaufszettel/`. Auf einem Android-Handy blieb
dort ein abgebrochener Installationsversuch hängen. Chrome erkennt
installierte Apps an ihrer Adresse und meldete deshalb „bereits installiert“,
ohne die App öffnen zu können. Unter der neuen Adresse ist die App davon
nicht betroffen. Die alte Adresse leitet weiter und entfernt dabei den alten
Zwischenspeicher. Die Mannschaftskasse auf derselben Domain behält ihre
Daten.

## Updates ausliefern

Bei jeder Änderung `CACHE` in `sw.js` und `APP_VERSION` in `app.js`
hochzählen. Die App lädt die neue Fassung beim nächsten Start. Unter
Einstellungen kann man mit **Nach Update suchen** sofort aktualisieren.
