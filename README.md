# Sondra AD

Automatischer Hintergrund-Downloader für Ihre Serien aus [Sondra](https://github.com/bananaaboy/Sondra). Läuft unterbrechungsfrei als Windows-App im System-Tray (mit Windows-Autostart und Standby-Schutz) oder ohne Fenster als Server-Dienst auf einem Laptop, Heimserver oder VPS.

Vite 7 · React 19 · TypeScript · Tailwind v4 · zustand · SQLite 3 · Electron · Node.js 22.

## Überblick

Sondra AD verbindet sich mit demselben `Sondra`-Ordner in Google Drive (`drive.file`), liest und synchronisiert `Sondra/Merkliste/Sondra-Merkliste.sqlite`, erkennt neu erschienene Staffeln und Episoden automatisch und lädt sie im Hintergrund herunter. Serien, die Sie in Sondra archiviert haben, bleiben dabei außen vor. Geladene Folgen landen fertig benannt und mit den passenden `appProperties` (`sondraSerie`, `sondraStaffel`, `sondraFolge`) direkt unter `Sondra/Serien/<Titel>/Staffel <n>/`, sodass sie in Sondra auf jedem Gerät sofort zum Abspielen bereitstehen.

| Reiter | Aufgabe |
|---|---|
| **Übersicht** | Laufzeitstatus, letzte und nächste Prüfung, die nächsten Folgen, aktive Downloads, Speicherbelegung und letzte Ereignisse |
| **Serien** | Dieselben Serien wie in Sondra, aus `Sondra-Merkliste.sqlite`, zu jeder ein Balken je Staffel mit dem, was vom Ungesehenen schon geladen ist, samt Auswahl für den Rest. Einzelprüfung mit Ergebnis (oder dem Grund, warum sie nicht ging), Hinzufügen neuer Serien sowie serienbezogene Regeln für Sprache, Modus und Vorausladen |
| **Kalender** | Derselbe Wochenkalender wie in Sondra: Sendetage Ihrer Serien samt Zeitraum und Pause, eingebundene Release-Kalender und eigene Termine mit Erinnerung. Zu jeder Folge steht, ob sie lädt, wartet oder schon da ist |
| **Warteschlange** | Laufende Downloads und Resumable-Uploads, Hoster-Wechsel, Sprach-Warteliste, Pause, Sofort-Wiederholung und zu jedem wartenden Eintrag der Grund. Ein eingefügter Serienlink öffnet die Auswahl: ganze Staffeln, Filme oder einzelne Folgen |
| **Speicher & Archiv** | Grenzwerte für Google Drive und lokale Datenträger, automatisches Löschen gesehener Folgen, Inaktivitäts-Regeln, Archiv-Verwaltung und Wiederherstellung |
| **Protokoll** | Durchsuchbares Ereignisprotokoll (`logs.jsonl`) für Downloads, Hoster-Fallbacks, Fehlversuche, Synchronisation, Speicherbereinigung und Archivierung |
| **Einstellungen** | Acht Teile: Verbindung, Downloads, Dauerbetrieb, Zeitplan, Meldungen, Darstellung (hell oder dunkel, Festtage), Erweitert und Über Sondra AD |

`Strg+K` öffnet die Schnellsuche über Serien, Warteschlange, Kalender, Bereiche und Einstellungen; eine eingefügte Adresse lässt sich dort direkt einreihen.

Farben und Formen sind dieselben wie in Sondra. Nur Sondra AD trägt Bernstein (`--color-accent` in `src/styles/theme.css`): in den beiden unteren Balken des Logos, im „AD“, im Streifen am oberen Rand und unter dem offenen Reiter. Die Symbole erzeugt `node scripts/icons.mjs`.

Windows merkt sich Symbole nach ihrem Pfad und zeigt sonst auch nach einem Update das alte Logo. Darum liegt neben der App eine eigene Symboldatei, deren Name aus dem Inhalt entsteht (`scripts/logo-ico.mjs`): Ändert sich das Logo, ändert sich der Name. Das Setup und die App stellen alle Verknüpfungen darauf um (`desktop/installer.nsh`, `desktop/shortcuts.mjs`).

### Was Sondra und Sondra AD teilen

| Datei oder Ordner in `Sondra/` | Umgang |
|---|---|
| `Merkliste/Sondra-Merkliste.sqlite` | Lesen und Schreiben. „Lesen“, Archiv-Markierungen, Sendetage und alles, was Sondra AD nicht kennt, bleiben beim Zurückschreiben erhalten |
| Kalender | Eigene Termine und die Quellen der Release-Kalender in beide Richtungen; Sendetage stehen bei den Serien |
| Tagebuch für Sondra Wrapped | Eigene Downloads werden ergänzt, abschaltbar unter **Einstellungen → Verbindung** |
| `Serien/`, `Archiv/`, `Geräte/` | Eigene Ordner von Sondra AD, mehrere werden auf einmal gelesen |
| `Lesen/`, `Galerie/` | Werden nicht gelesen und auch im Papierkorb nicht angefasst |

## Verbindung mit Sondra & Google Drive

Sondra AD unterstützt drei Wege zur Anmeldung, damit sowohl lokale Windows-Rechner als auch entfernte Server ohne Bildschirm unkompliziert eingerichtet werden können:

1. **Übernahme aus einer lokalen Sondra-App:** Erkennt eine bestehende Installation unter `%APPDATA%\Sondra` automatisch und übernimmt Google-Drive-Anmeldung, Cookie-Quelle, Netzwerkadapter sowie vorhandene `yt-dlp`- und `ffmpeg`-Werkzeuge mit einem Klick. Die Serien verschlüsselt Sondra seit 1.3.13 auf dem Rechner; sie kommen über Google Drive.
2. **Direkte Anmeldung im Browser:** Öffnet den OAuth-PKCE-Ablauf lokal und speichert die Anmeldung verschlüsselt, siehe [Sicherheit](#sicherheit).
3. **Mit anderem Gerät koppeln (`SONDRA-AD-PAIR-2.`):** Exportiert Anmeldung, Cookies und Grundeinstellungen auf dem Hauptrechner, geschützt mit einem Kopplungscode ab 12 Zeichen (scrypt + AES-256-GCM), zur direkten Übernahme auf einem Server oder zweiten Laptop — ganz ohne Browser auf dem Zielgerät.

Zusätzlich trägt sich Sondra AD mit einem ECDSA-P-256-signierten Geräteeintrag unter `Sondra/Geräte/` ein.

## Automatischer Download, Hoster-Fallback & Wiederholungen

- **Welche Serien:** Überwacht wahlweise Einträge mit Status `Am Schauen`, `Laufend`, `Hiatus`, `Angekündigt`, `Später`, `Pausiert` und `Fertig`. Erscheint bei einer bereits abgeschlossenen Serie online eine neue Staffel oder Zusatzfolge, wird sie automatisch erkannt und eingereiht. Während einer Pause genügt eine Prüfung am Tag.
- **Laufend abgeglichen:** Alle 15 Sekunden fragt Sondra AD mit einer kleinen Anfrage, ob sich die Serien in Google Drive geändert haben. Was in Sondra dazukommt oder dort anders eingestellt wird, prüft es gleich, auch mitten in einer laufenden Runde. Der volle Abgleich mit Folgen, Kalender und Tagebuch folgt im eingestellten Takt.
- **Nichts hält die Prüfung auf:** Abgleich, Prüfung, Aufräumen und Downloads laufen unabhängig voneinander, jeder Schritt hat eine Zeitgrenze. Nach dem Standby und sobald das Netz zurück ist, sieht Sondra AD sofort nach.
- **Genau zur Erscheinungszeit:** Eingebundene Release-Kalender (AniWorld, SerienStream, AniList, LiveChart, `.ics`) und eingetragene Sendezeiten sagen, wann eine Folge kommt. Dann sieht Sondra AD kurz darauf nach und bis zu drei Stunden lang immer wieder, bis sie da ist.
- **Mehrere Verbindungen:** Dateien kommen in Teilen zu 4 MB über vier Verbindungen, HLS-Streams über sechs. Bricht eine ab, geht es an derselben Stelle weiter. Ein Tempolimit gilt für alle Downloads zusammen.
- **Hoster-Reihenfolge:** Prüft bei AniWorld- und SerienStream-Episoden nacheinander `VOE`, `FileMoon`, `Vidmoly`, `Streamtape`, `Vidoza` und `Doodstream` (Reihenfolge frei anpassbar) sowie `yt-dlp` für weitere Quellen. Antwortet ein Hoster mit einem Fehler oder abgebrochenem Stream, wechselt Sondra AD sofort zum nächsten Spiegelserver. Gibt keiner das Video heraus, steht bei jedem, woran es lag.
- **Gründe statt Fehlversuche:** Kennt die Seite eine Folge nicht, führt sie dort noch keinen Stream, lehnt sie automatische Abrufe ab oder antwortet sie gar nicht, steht genau das in der Warteschlange, bei der Serie und im Protokoll (`engine/reasons.mjs`). Nichts davon zählt als Fehlversuch: Sondra AD sieht erst bald und dann seltener wieder nach und fragt eine stumme Seite nur einmal für alle. Nie kommt eine andere Folge an die Stelle der verlangten.
- **Sprache:** Fehlt die gewählte Sprache oder gibt kein Hoster sie heraus, lädt gleich die nächste aus der eigenen Reihenfolge, auch beim Auto-Upgrade. Wer lieber wartet, schaltet **Auf Wunschsprache warten** ein, mit oder ohne Frist; `Andere Sprache laden` in der Warteschlange nimmt eine wartende Folge trotzdem sofort.
- **Tausch gegen die Wunschsprache:** Gibt es eine geladene Folge später in einer Sprache, die weiter vorn steht, lädt Sondra AD sie neu. Erst wenn die neue Datei liegt, geht die alte: von der Festplatte und von WebDAV ganz, in Google Drive in den Papierkorb. Gefragt wird jede Folge höchstens einmal am Tag. Gesehenes, selbst in dieser Sprache Ausgesuchtes und von Hand Gelöschtes bleibt, wie es ist.
- **Regeln je Serie:** Sprache, Qualität, Umfang, Vorrat und Speicherbudget lassen sich für jede Serie eigens festlegen, über `Mehrere anpassen` unter **Serien** auch für viele auf einmal.
- **Normales MP4 ohne FFmpeg:** HLS-Mitschnitte (MPEG-TS) und Streams mit getrennter Tonspur packt Sondra AD selbst ohne Neukodierung in ein MP4 (`engine/mp4.mjs`). FFmpeg braucht es nur zum Verkleinern fürs Archiv, für MP3 und andere Tonformate und für seltene Verschlüsselungen.
- **Exponentielle Wiederholung:** Abgebrochene und fehlgeschlagene Downloads werden automatisch mit wachsendem Abstand erneut versucht und bei zurückkehrender Internetverbindung sofort wieder aufgenommen.
- **Eine Meldung je Serie:** Lädt eine ganze Staffel, kommt eine einzige Nachricht, wenn alle Folgen durch sind: wie viele geladen sind, wie viele nicht gingen (mit Grund) und was noch wartet (`engine/batchNotify.mjs`).
- **Zero-Footprint-Upload:** Im Standardmodus `Nur Google Drive` wird jede Folge in einem temporären Arbeitsordner vorbereitet, per wiederaufnehmbarem Chunk-Upload (HTTP 308) nach Google Drive übertragen und lokal unmittelbar danach gelöscht.

## Speicherbereinigung & Inaktivitäts-Archiv

Unter **Speicher & Archiv** lässt sich genau festlegen, ab wann Sondra AD Platz schafft:

- **Speicher-Grenzwerte:** Maximalbelegung des `Sondra`-Ordners in Google Drive (GB), minimal freizuhaltender Google-Drive-Speicher (GB) sowie minimaler lokaler Freispeicher (GB).
- **Lösch-Reihenfolge:** Zuerst werden Serienfolgen im Drive-Papierkorb endgültig gelöscht (nie Bilder der Galerie oder Kapitel), danach werden bereits als `gesehen` markierte Episoden ab der ältesten gelöscht (wobei pro Serie eine einstellbare Anzahl zuletzt gesehener Folgen erhalten bleibt). Ungesehene Episoden bleiben geschützt. Auf der Festplatte gilt dasselbe, und dort geht nur weg, was Sondra AD selbst geladen hat; andere Dateien im Zielordner bleiben immer liegen. Eine Vorschau zeigt vorab alle betroffenen Dateien.
- **Volles Ziel:** Ist in Google Drive, auf der Festplatte oder auf dem WebDAV-Server nicht genug Platz, warten die Downloads mit diesem Grund, ohne etwas umsonst zu laden, und gehen von selbst weiter.
- **Lange nicht genutzt:** Serien ohne Aktivität seit `X` Tagen (gemessen an `lastOpenedAt`, Schau-Historie und Dateiänderungsdatum) können automatisch nach `Sondra/Archiv/<Titel>/Staffel <n>/` verschoben, mit FFmpeg platzsparend auf `720p` oder `480p` verkleinert, aus Google Drive auf eine lokale Festplatte ausgelagert, für weitere Auto-Downloads pausiert oder nach einer zweiten Frist endgültig entfernt werden. Archivierte Folgen lassen sich jederzeit mit einem Klick nach `Sondra/Serien/` zurücklegen.

## Installation, Microsoft Store & Website

### Windows-App (Microsoft Store, Setup-`.exe` & Portabel)

Sondra AD ist hauptsächlich als eigenständige Windows-Anwendung konzipiert und wird in drei Fassungen gebaut:

- **Microsoft Store (`.appx` / MSIX):** Signiertes Store-Paket für Windows 10 und 11 (`Sondra-AD-Store-<Version>.appx` für `x64` und `Arm64`) ohne SmartScreen-Abfrage und mit automatischen Updates über den Store.
- **`Sondra-AD-Setup.exe`** (für Arm-Rechner: `Sondra-AD-Setup-arm64.exe`): Installiert Sondra AD unter `Programme`, legt Startmenü- und Desktop-Verknüpfungen an und startet auf Wunsch automatisch minimiert im System-Tray (`--minimized`). Stille Installation: `Sondra-AD-Setup.exe /S`.
- **`Sondra-AD-Portable.exe`** (für Arm-Rechner: `Sondra-AD-Portable-arm64.exe`): Startet ohne Installation und legt sämtliche Einstellungen, Datenbanken und Protokolle daneben im Ordner `Sondra-AD-Daten` ab.

Über die [Releases](https://github.com/bananaaboy/Sondra-AD/releases/latest) stehen die `.exe`-Pakete bereit; die MSIX-Pakete für das Partner Center entstehen bei jedem Lauf des `Desktop`-Workflows.

Die lokale Oberfläche nutzt Port `47210` (portabel: `47211`), sodass Sondra und Sondra AD problemlos gleichzeitig auf demselben Rechner laufen.

### Statische Website (`dist/`)

Wird das gebaute Verzeichnis `dist/` statisch ausgeliefert (etwa über Vercel, Cloudflare Pages oder GitHub Pages ohne lokalen Hintergrunddienst), zeigt Sondra AD automatisch die reine Informations- und Download-Website mit **Downloads** (Windows-Setup, Microsoft Store, Portabel, SmartScreen-Hinweis), **Datenschutz**, **Lizenzen** und **Einrichtung & Hilfe** an.

### Server-Modus (Windows, Linux, macOS)

Auf einem Server oder Laptop ohne Fenster startet Sondra AD direkt über Node.js 22:

```bash
npm ci
npm run build
npm start
```

Optionale Umgebungsvariablen für den Server-Betrieb:

| Variable | Bedeutung |
|---|---|
| `SONDRA_AD_PORT` | HTTP-Port der Oberfläche und API (Standard: `47210`) |
| `SONDRA_AD_HOST` | Bind-Adresse, z. B. `127.0.0.1` oder `0.0.0.0` im Heimnetz |
| `SONDRA_AD_DATA_DIR` | Pfad für Konfiguration, Serien und Protokolle |
| `SONDRA_AD_ACCESS_TOKEN` | Eigener Zugangsschlüssel. Ohne ihn legt der Server beim ersten Start einen an |
| `SONDRA_AD_KEY_FILE` | Ort des Schlüssels für die Daten, etwa ein eingehängtes Geheimnis statt `.vault-key` im Datenordner |
| `SONDRA_GOOGLE_CLIENT_ID` | Eigene Google-OAuth-Client-ID (Typ „Desktop-App“) |
| `SONDRA_GOOGLE_CLIENT_SECRET` | Zugehöriger Google-OAuth-Client-Schlüssel |

Der Server verlangt immer einen Zugangsschlüssel. Beim ersten Start steht im Terminal ein Link, der den Browser einmal anmeldet; später zeigt `npm start -- --show-key` den Schlüssel. Über das Internet gehört ein Proxy mit HTTPS davor. Er muss `Host` oder `X-Forwarded-Host` und `X-Forwarded-Proto` weitergeben.

## Sicherheit

- **Daten:** Einstellungen, Serien, Warteschlange, Verlauf, Protokoll, Kalender, Cookies und Google-Anmeldung liegen verschlüsselt im Datenordner (AES-256-GCM, `engine/vault.mjs`). Beim ersten Start nach einem Update werden die offenen Dateien älterer Versionen umgestellt; ältere Versionen können sie danach nicht mehr lesen.
- **Schlüssel:** In der installierten App verschließt ihn Windows für das eigene Benutzerkonto. Kopiert man nur den Ordner auf einen anderen PC, geht er dort nicht auf; dafür gibt es die Kopplung. Auf dem Server liegt er in `.vault-key`, lesbar nur für das Konto des Dienstes. Die portable Fassung hat ihn bei den Daten; wer den Stick findet, kann also Ihre Serien lesen. Zugangsdaten verschließt dort Windows, an einem anderen PC sind sie neu einzugeben.
- **Sperre aus Sondra:** Gilt in Sondra eine Sperre für alle Geräte, liegen Serien, Kalender und Tagebuch in Google Drive verschlüsselt (XChaCha20-Poly1305). Sondra AD fragt einmal nach der Sperre und behält nur den Schlüssel für diese Listen, verschlüsselt im Datenordner (`engine/accountLock.mjs`). Ohne ihn überschreibt es dort nichts.
- **Was offen bleibt:** die geladenen Videos, das Startprotokoll `sondra-ad.log`, die Fensterposition und, solange yt-dlp läuft, dessen Cookie-Datei.
- **Der lokale Dienst** beantwortet nur das eigene Fenster und angemeldete Browser, keine fremden Webseiten. Gespeicherte Geheimnisse gibt er nicht wieder heraus.
- **Verbindungen:** Zertifikate werden überall geprüft. Links aus dem Internet führen nicht ins Heimnetz, und nur Video- und Tondateien werden abgelegt.

## Entwicklung & Prüfung

| Befehl | Beschreibung |
|---|---|
| `npm run dev` | Vite-Entwicklungsserver |
| `npm run typecheck` | TypeScript-Typprüfung ohne Dateiausgabe |
| `npm run build` | Produktionsbündel nach `dist/` bauen |
| `npm run verify` | Vollständige Funktionsprüfung (Symbole und Verknüpfungen, SQLite-Datei der Serien, Sperre aus Sondra, Meldungen je Serie, Prüftakt, Kalender und Release-Kalender, Kopplungspaket, Verschlüsselung und Umstellung alter Daten, Zugriffsschutz, Geräte-Signatur, Hoster-Fallback, Gründe und Auswahl aus einem Serienlink, Laden in Teilen, Resumable-Upload, WebDAV, Staffel-Erkennung, Speicherbereinigung, volle Ziele und gleiche Namen, Archiv, Updates und Beenden der Windows-App) |
| `npm run verify:e2e` | Browser-End-to-End-Prüfung (App-Modus und statische Download-/Datenschutz-/Lizenz-Website) |
| `npm run build:desktop` | Windows-Installer (`NSIS`) und portable Fassung bauen |
| `node scripts/build-desktop.mjs --store` | MSIX-Paket für den Microsoft Store bauen |

## Lizenz

MIT — siehe [`LICENSE`](LICENSE) und [`public/lizenz.html`](public/lizenz.html). Datenschutzerklärung unter [`public/datenschutz.html`](public/datenschutz.html).
