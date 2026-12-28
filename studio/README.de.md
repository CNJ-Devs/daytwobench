![DayTwoBench](web/public/daytwobench-banner.png)

# DayTwoBench Studio

[English](README.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Español](README.es.md) · Deutsch · [简体中文](README.zh-CN.md)

*Evaluating AI Coding Workflows Beyond Day One*

DayTwoBench Studio vergleicht, wie KI-gestützte Programmierabläufe ein Repository über mehrere Änderungen hinweg pflegen. Mit den drei Tickets aus `mini-oracle-ts` kannst du verfolgen, was jeder Workflow liefert, welche Fehler er einführt und welche er behebt.

Ein **Track** enthält den Ausgangsstand, die Tickets und die Prüfprogramme. Jeder **Versuchsarm** führt einen Workflow in einem eigenen Repository aus. Der **virtuelle Product Owner** beantwortet Fragen anhand des Tickets und des Produktwissens. Der Host prüft Änderungen und verwaltet die Git-Historie.

## Beauftrage deinen Programmieragenten

Öffne das Repository in deinem Agenten und bitte ihn, dem [CLI-Leitfaden](docs/agent-cli.md) zu folgen.

> Bereite Studio vor und vergleiche einen Workflow, der zuerst einen Plan schreibt, mit Agent Default auf `mini-oracle-ts`. Zeig mir den Versuchsplan und warte auf meine Freigabe. Schick mir gleich nach dem Start den Live-Link, stelle mir offene Fragen hier im Chat und fasse am Ende die Prüfung zusammen.

## Lokal starten

Du brauchst Node.js, pnpm und Git. Prüfe die [Voraussetzungen](docs/agent-cli.md#prepare-the-checkout) und führe die Befehle in `studio/` oder im Stammverzeichnis des entpackten Archivs aus. Wenn der Build bereit ist, kannst du `setup` überspringen.

```sh
./daytwobench doctor
./daytwobench setup
./daytwobench up --tracks-dir ./tracks
```

Öffne die von `up` ausgegebene Loopback-URL. Für einen anderen Port verwende bei jedem Aufruf denselben Wert für `--port`. Mit `down` beendest du den von der CLI verwalteten Server.

## Vier Arbeitsbereiche

| Arbeitsbereich | Aufgaben |
| --- | --- |
| Launcher | Wähle Track, Workflows und Laufzeitumgebung aus. Prüfe vor dem Start Kompatibilität und Budgets. |
| Live Mission | Verfolge den Fortschritt, beantworte Fragen und halte einzelne Arme an oder setze sie fort. |
| Forge Board | Prüfe Issues, Pull Requests, Prüfnachweise, Änderungen und Merges. |
| Evidence Lab | Vergleiche Ergebnisse pro Aufgabe, verfolge Regressionen und exportiere ausgewählte Ergebnisse. |

Du kannst die Sprache der Oberfläche und der Berichte getrennt wählen. Das Design folgt dem System oder bleibt hell oder dunkel. Tickets, Code und Gesprächsprotokolle bleiben im Original erhalten.

## Einen Vergleich durchführen

`agent-default` ist der einzige eingebaute Kontrollarm. Importiere [deklarative Pakete](workflows/README.md) oder binde sie ein, um weitere Workflows hinzuzufügen. Prüfe zuerst den mitgelieferten Track offline.

```sh
./daytwobench gate mini-oracle-ts --tracks-dir ./tracks --skip-llm-gate
```

Verwende für alle Arme denselben Track-Stand, dasselbe Modell und dasselbe Profil. [Prüfe den Plan](docs/agent-cli.md#prepare-and-launch) und bestätige vor dem Start die Kosten und die gewählte Isolation.

Nutze `./daytwobench help` für die JSON-CLI und `pnpm bench --help` für Läufe im Vordergrund.

## Nachweise prüfen und verifizieren

Wähle in Evidence Lab die sichtbaren Arme, Kennzahlen und die Vergleichsbasis. Filter lassen das ursprüngliche Urteil unverändert. Setze `RUN_ID` vor dem vollständigen Export auf die ID eines bewerteten Laufs.

```sh
./daytwobench view "$RUN_ID" --list
./daytwobench export-bundle "$RUN_ID" result.tar.gz
./daytwobench verify-bundle result.tar.gz
```

Die statische Prüfung kontrolliert die interne Integrität des Pakets. Zum Abgleich der Fingerabdrücke brauchst du ein unabhängiges, vertrauenswürdiges Register. Keine der beiden Prüfungen belegt, wer ein unsigniertes Archiv erstellt hat.

Für eine [unabhängige Neubewertung](docs/agent-cli.md#portable-evidence-and-independent-verification) benötigst du den identischen, vertrauenswürdigen Track und `--regrade`. Die Offline-Sandbox führt die Prüfprogramme ohne Modellaufrufe aus.

## Isolation, Datenschutz und Kosten

- Prüfe vor der Ausführung den Code des Tracks. Wähle ausdrücklich Seatbelt oder Docker und behebe Probleme mit der Sandbox, bevor du fortfährst.
- Belasse Zugangsdaten auf dem Host und schütze die Laufverzeichnisse vor fremdem Zugriff. Prüfe Code und Gespräche, bevor du Nachweise weitergibst.
- Echte Läufe, Wiederholungen und optionale Bewertungen können Modellkosten verursachen. Eine Anfrage kann das Budget überschreiten, bevor der Verbrauch gemeldet wird.

## Leitfäden

- [CLI, Entscheidungen und lange Läufe](docs/agent-cli.md)
- [Tracks, Import und Bewertung](docs/tracks.md)
- [Workflow-Pakete und Werkzeuge](workflows/README.md)
- [Modelle und Preise](models/README.md)
- [Laufzeitumgebungen für Agenten](harnesses/README.md)
- [Forge und Prüfnachweise des Hosts](docs/forge.md)
- [Isolation mit Docker](docs/docker.md)

## Für Maintainer

Im [Leitfaden für Mitwirkende](AGENTS.md#content-and-verification) findest du die lokalen Freigabeprüfungen und den Umfang der CI.

```sh
pnpm test:release
pnpm provenance:verify
pnpm package:source
```

Das Quellarchiv und die SHA-256-Prüfsumme liegen in `release/`. Lokale Läufe, Zugangsdaten und installierte Abhängigkeiten bleiben außerhalb des Pakets.
