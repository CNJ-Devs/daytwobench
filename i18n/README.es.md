<p align="center">
  <img src="../assets/daytwobench-banner.png" alt="DayTwoBench — Evaluating AI Coding Workflows Beyond Day One" width="100%" />
</p>

<h1 align="center">DayTwoBench</h1>

<p align="center">
  <strong>Measuring how coding workflows hold up over time.</strong><br />
  Una especificación de benchmark independiente del flujo de trabajo para evaluar la gestión de software a largo plazo: cambios iterativos, requisitos cambiantes, complejidad creciente y colaboración en frío.
</p>

<p align="center">
  <a href="../.github/workflows/verify.yml"><img src="https://img.shields.io/github/actions/workflow/status/CNJ-Devs/daytwobench/verify.yml?style=plastic&label=Verify&labelColor=444D56" alt="Verify" /></a>
  <a href="../schemas/"><img src="https://img.shields.io/badge/Schemas-6_contracts-9A6700?style=plastic&labelColor=444D56" alt="Schemas: 6 contracts" /></a>
  <a href="../schemas/metrics.catalog.json"><img src="https://img.shields.io/badge/Metrics-53_defined-6E7781?style=plastic&labelColor=444D56" alt="Metrics: 53 defined" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/github/license/CNJ-Devs/daytwobench?style=plastic&label=License&labelColor=444D56&color=0969DA" alt="License: MIT" /></a>
</p>

<p align="center">
  <a href="../README.md">English</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · Español · <a href="README.de.md">Deutsch</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

> Esta es una traducción del [README](../README.md) canónico en inglés. Las especificaciones completas residen en [`docs/`](../docs/).

---

## Qué mide

Cuatro dimensiones principales respaldadas por 53 métricas autodescriptivas (incluidos diagnósticos no clasificatorios) definidas en [`schemas/metrics.catalog.json`](../schemas/metrics.catalog.json):

| Dimensión | Enfoque |
| :--- | :--- |
| **Estabilidad evolutiva (Evolution Stability)** | Fiabilidad en la entrega, retención ante regresiones y resiliencia frente a fallos conforme se acumulan cambios secuenciales |
| **Coherencia del código (Codebase Coherence)** | Alineación interna entre código, pruebas, configuraciones operativas y registros del repositorio al cambiar requisitos y retirarse integraciones heredadas |
| **Comprensión colaborativa (Collaborative Comprehension)** | Claridad con la que el repositorio comunica sus invariantes y fundamentos de diseño a un colaborador humano o agente de IA que parte en frío |
| **Economía de tokens y tiempo (Token &amp; Time Economy)** | Eficiencia global en tokens y tiempo de reloj, y cómo escala la sobrecarga de mantenimiento al crecer la base de código |

## Contenido del repositorio

| Ruta | Alcance |
| :--- | :--- |
| [`docs/methodology.md`](../docs/methodology.md) | Diseño experimental, cuatro dimensiones principales, principios de integridad y límites metodológicos |
| [`docs/track-contract.md`](../docs/track-contract.md) | Estructura de paquetes de track independiente del flujo de trabajo, reglas de neutralidad, `protectedPaths`, contratos de evaluación y resúmenes canónicos |
| [`schemas/`](../schemas/) | Seis contratos canónicos: [`exam.schema.json`](../schemas/exam.schema.json), [`handoff-qa.schema.json`](../schemas/handoff-qa.schema.json), [`grader-results.schema.json`](../schemas/grader-results.schema.json), [`graders.d.ts`](../schemas/graders.d.ts), [`metrics.schema.json`](../schemas/metrics.schema.json) y [`metrics.catalog.json`](../schemas/metrics.catalog.json) |
| [`scripts/verify-tracks.mjs`](../scripts/verify-tracks.mjs) | Verificador sin conexión para esquemas, higiene de tracks, neutralidad, contratos de evaluación, incrementos monótonos de `trackVersion` y resúmenes SHA-256 canónicos |
| [`skills/daytwobench-track/`](../skills/daytwobench-track/SKILL.md) | Skill de autoría, evaluación y calibración ciega de tracks (`npx skills add CNJ-Devs/daytwobench --skill daytwobench-track`) |
| [`studio/`](../studio/README.es.md) | DayTwoBench Studio — banco de trabajo local de evaluación, CLI, ejecutor en sandbox e informes reproducibles |

## Verificación sin conexión

Requiere **Node.js >= 22.18.0** y **pnpm** (`packageManager: pnpm@9.0.0`).

```sh
pnpm install --frozen-lockfile

# Verify schemas and any tracks under ./tracks
node scripts/verify-tracks.mjs
# or: pnpm run verify:tracks

# Verify an external track directory or a single track package
node scripts/verify-tracks.mjs --tracks-dir <path-to-tracks>
node scripts/verify-tracks.mjs --tracks-dir <path-to-tracks> --track <track-id>
```

## Banco de trabajo local (Studio)

Usa DayTwoBench Studio para ejecutar evaluaciones en local, inspeccionar la Forge basada en Git y publicar comparaciones reproducibles. Para instalación y uso de la interfaz, consulta [`studio/README.es.md`](../studio/README.es.md); para flujos CLI guiados por agentes, consulta [`studio/docs/agent-cli.md`](../studio/docs/agent-cli.md).

## Principios de integridad

Consulta [`docs/methodology.md`](../docs/methodology.md#4-evaluation-integrity-principles) para las reglas completas:

- **Denominadores estrictos** — Las ejecuciones detenidas tempranamente permanecen como resultados terminales; las tasas de aprobación dividen por el tamaño total del track o época, mientras que los promedios de costo y duración dividen solo por las tareas intentadas.
- **Evaluación ciega y antitrampas** — `protectedPaths` bloqueados, aislamiento sin conexión y escaneos deterministas de diffs/logs previenen el debilitamiento de pruebas y la filtración de flujos de trabajo.
- **Identidad de entrada y snapshots versionados** — `trackVersion` y los resúmenes SHA-256 canónicos establecen la identidad de entrada y los niveles de confianza; cualquier modificación a un track publicado debe incrementar estrictamente `trackVersion` para preservar la reproducibilidad independiente sin mezclar resultados entre versiones.
- **Honestidad estadística** — Las ejecuciones de múltiples intentos informan varianza, fiabilidad `pass^k` e intervalos de significación pareados, marcando diferencias no significativas como `n.s.`.

## Cita

```bibtex
@misc{daytwobench2026,
  title  = {DayTwoBench: Evaluating AI Coding Workflows Beyond Day One},
  author = {DayTwoBench Contributors},
  year   = {2026},
  url    = {https://github.com/CNJ-Devs/daytwobench}
}
```

## Licencia

[MIT](../LICENSE)
