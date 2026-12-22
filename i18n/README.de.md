<p align="center">
  <img src="../assets/daytwobench-banner.png" alt="DayTwoBench — Evaluating AI Coding Workflows Beyond Day One" width="100%" />
</p>

<h1 align="center">DayTwoBench</h1>

<p align="center">
  <strong>Measuring how coding workflows hold up over time.</strong><br />
  Eine workflow-agnostische Benchmark-Spezifikation zur Bewertung langfristiger Softwarepflege — iterative Änderungen, sich wandelnde Anforderungen, wachsende Komplexität und Zusammenarbeit ohne Vorkontext.
</p>

<p align="center">
  <a href="../.github/workflows/verify.yml"><img src="https://img.shields.io/github/actions/workflow/status/CNJ-Devs/daytwobench/verify.yml?style=plastic&label=Verify&labelColor=444D56" alt="Verify" /></a>
  <a href="../schemas/"><img src="https://img.shields.io/badge/Schemas-6_contracts-9A6700?style=plastic&labelColor=444D56" alt="Schemas: 6 contracts" /></a>
  <a href="../schemas/metrics.catalog.json"><img src="https://img.shields.io/badge/Metrics-53_defined-6E7781?style=plastic&labelColor=444D56" alt="Metrics: 53 defined" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/github/license/CNJ-Devs/daytwobench?style=plastic&label=License&labelColor=444D56&color=0969DA" alt="License: MIT" /></a>
</p>

<p align="center">
  <a href="../README.md">English</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · Deutsch · <a href="README.zh-CN.md">简体中文</a>
</p>

> Dies ist eine Übersetzung des kanonischen englischen [README](../README.md). Die vollständigen Spezifikationen befinden sich unter [`docs/`](../docs/).

---

## Was gemessen wird

Vier Kerndimensionen, gestützt auf 53 selbstbeschreibende Metriken (einschließlich nicht gerankter Diagnostik) in [`schemas/metrics.catalog.json`](../schemas/metrics.catalog.json):

| Dimension | Fokus |
| :--- | :--- |
| **Evolutionsstabilität (Evolution Stability)** | Lieferzuverlässigkeit, Regressionsfestigkeit und Fehlerrobustheit bei aufeinanderfolgenden Änderungen |
| **Codebase-Kohärenz (Codebase Coherence)** | Interne Stimmigkeit zwischen Code, Tests, Betriebskonfigurationen und Repository-Aufzeichnungen bei Anforderungswechseln und abgelösten Integrationen |
| **Kollaborationsverständnis (Collaborative Comprehension)** | Wie klar das Repository seine Invarianten und Entscheidungsgründe für neue menschliche Mitwirkende oder KI-Agenten ohne Vorkontext vermittelt |
| **Token- &amp; Zeitökonomie (Token &amp; Time Economy)** | Gesamteffizienz bei Tokens und Laufzeit sowie die Skalierung des Wartungsaufwands mit wachsender Codebase |

## Repository-Inhalt

| Pfad | Umfang |
| :--- | :--- |
| [`docs/methodology.md`](../docs/methodology.md) | Versuchsdesign, vier Kerndimensionen, Integritätsprinzipien und methodische Grenzen |
| [`docs/track-contract.md`](../docs/track-contract.md) | Workflow-agnostische Track-Struktur, Neutralitätsregeln, `protectedPaths`, Grader-Verträge und kanonische Digests |
| [`schemas/`](../schemas/) | Sechs kanonische Verträge: [`exam.schema.json`](../schemas/exam.schema.json), [`handoff-qa.schema.json`](../schemas/handoff-qa.schema.json), [`grader-results.schema.json`](../schemas/grader-results.schema.json), [`graders.d.ts`](../schemas/graders.d.ts), [`metrics.schema.json`](../schemas/metrics.schema.json) und [`metrics.catalog.json`](../schemas/metrics.catalog.json) |
| [`scripts/verify-tracks.mjs`](../scripts/verify-tracks.mjs) | Offline-Prüfer für Schemas, Track-Hygiene, Neutralität, Grader-Verträge, monotone `trackVersion`-Erhöhungen und kanonische SHA-256-Digests |
| [`skills/daytwobench-track/`](../skills/daytwobench-track/SKILL.md) | Skill für Track-Erstellung, Grader-Design und blinde Kalibrierung (`npx skills add CNJ-Devs/daytwobench --skill daytwobench-track`) |
| [`studio/`](../studio/README.de.md) | DayTwoBench Studio — lokale Evaluations-Workbench, CLI, Sandbox-Runner und reproduzierbare Berichte |

## Offline-Verifizierung

Erfordert **Node.js >= 22.18.0** und **pnpm** (`packageManager: pnpm@9.0.0`).

```sh
pnpm install --frozen-lockfile

# Verify schemas and any tracks under ./tracks
node scripts/verify-tracks.mjs
# or: pnpm run verify:tracks

# Verify an external track directory or a single track package
node scripts/verify-tracks.mjs --tracks-dir <path-to-tracks>
node scripts/verify-tracks.mjs --tracks-dir <path-to-tracks> --track <track-id>
```

## Lokale Workbench (Studio)

Nutze DayTwoBench Studio, um Evaluationen lokal auszuführen, die Git-basierte Forge zu prüfen und reproduzierbare Vergleiche zu veröffentlichen. Einrichtung und Nutzung der Oberfläche beschreibt [`studio/README.de.md`](../studio/README.de.md); agentengesteuerte CLI-Abläufe beschreibt [`studio/docs/agent-cli.md`](../studio/docs/agent-cli.md).

## Integritätsprinzipien

Die vollständigen Regeln stehen in [`docs/methodology.md`](../docs/methodology.md#4-evaluation-integrity-principles):

- **Strikte Nenner** — Frühzeitig gestoppte Läufe bleiben Endergebnisse; Erfolgsquoten teilen durch die volle Track- oder Epochengröße, während Kosten- und Zeitmittelwerte ausschließlich die versuchten Aufgaben einbeziehen.
- **Blinde Bewertung &amp; Schutz vor Manipulation** — Gesperrte `protectedPaths`, Offline-Sandboxing und deterministische Diff-/Log-Scans verhindern abgeschwächte Tests und Workflow-Leaks.
- **Eingabeidentität &amp; versionierte Track-Snapshots** — `trackVersion` und kanonische SHA-256-Digests bestimmen Eingabeidentität und Vertrauensstufen; jede Änderung an einem veröffentlichten Track muss `trackVersion` strikt erhöhen, damit Snapshots unabhängig reproduzierbar bleiben und Ergebnisse verschiedener Versionen nicht vermischt werden.
- **Statistische Ehrlichkeit** — Läufe mit mehreren Versuchen berichten Varianz, `pass^k`-Zuverlässigkeit und gepaarte Signifikanzintervalle; nicht signifikante Differenzen werden als `n.s.` markiert.

## Zitation

```bibtex
@misc{daytwobench2026,
  title  = {DayTwoBench: Evaluating AI Coding Workflows Beyond Day One},
  author = {DayTwoBench Contributors},
  year   = {2026},
  url    = {https://github.com/CNJ-Devs/daytwobench}
}
```

## Lizenz

[MIT](../LICENSE)
