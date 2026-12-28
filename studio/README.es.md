![DayTwoBench](web/public/daytwobench-banner.png)

# DayTwoBench Studio

[English](README.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · Español · [Deutsch](README.de.md) · [简体中文](README.zh-CN.md)

*Evaluating AI Coding Workflows Beyond Day One*

DayTwoBench Studio compara cómo mantienen un repositorio distintos flujos de programación con IA a lo largo de una serie de cambios. Empieza con las tres tareas de `mini-oracle-ts` y revisa qué entrega cada flujo, qué fallos introduce y cuáles corrige.

Una **pista** aporta los archivos iniciales, las tareas y los evaluadores. Cada **brazo** ejecuta un flujo en su propio repositorio. El **responsable virtual de producto** responde a partir de la tarea y la documentación del producto. El sistema anfitrión verifica los cambios y controla el historial de Git.

## Pídeselo a tu agente de programación

Abre el repositorio con tu agente y pídele que siga la [guía de la CLI](docs/agent-cli.md).

> Prepara Studio y compara un flujo que planifique antes de programar con Agent Default en `mini-oracle-ts`. Enséñame el plan y espera mi aprobación. Al empezar, envíame enseguida el enlace de seguimiento. Consúltame aquí las decisiones pendientes y resume la auditoría al terminar.

## Inicio local

Necesitas Node.js, pnpm y Git. Revisa los [requisitos](docs/agent-cli.md#prepare-the-checkout) y ejecuta estos comandos desde `studio/` o la raíz del archivo descomprimido. Omite `setup` si ya tienes una compilación lista.

```sh
./daytwobench doctor
./daytwobench setup
./daytwobench up --tracks-dir ./tracks
```

Abre la URL local que devuelve `up`. Para cambiar de puerto, usa siempre el mismo valor de `--port`. Detén el servidor gestionado por la CLI con `down`.

## Cuatro espacios de trabajo

| Espacio | Qué puedes hacer |
| --- | --- |
| Launcher | Elige la pista, los flujos y el entorno de ejecución. Comprueba la compatibilidad y revisa los presupuestos antes de empezar. |
| Live Mission | Sigue el progreso, responde a preguntas y detén o reanuda un brazo. |
| Forge Board | Revisa incidencias, solicitudes de integración, comprobantes de verificación, diferencias y fusiones. |
| Evidence Lab | Compara entregas por tarea, rastrea regresiones y exporta los resultados seleccionados. |

Elige por separado el idioma de la interfaz y el de los informes. El tema puede seguir al sistema o fijarse en claro u oscuro. Las tareas, el código y las conversaciones se conservan en su idioma original.

## Ejecuta una comparación

`agent-default` es el único control integrado. Importa o monta [paquetes declarativos](workflows/README.md) para añadir otros flujos. Empieza con una comprobación sin conexión de la pista incluida.

```sh
./daytwobench gate mini-oracle-ts --tracks-dir ./tracks --skip-llm-gate
```

Usa la misma revisión de la pista, el mismo modelo y el mismo perfil en todos los brazos. [Revisa el plan](docs/agent-cli.md#prepare-and-launch) y confirma el coste y el aislamiento antes de empezar.

Consulta `./daytwobench help` para la CLI JSON y `pnpm bench --help` para las ejecuciones en primer plano.

## Inspecciona y verifica las evidencias

Selecciona los brazos, las métricas y la referencia en Evidence Lab. Los filtros conservan el veredicto original. Asigna a `RUN_ID` el identificador de una ejecución evaluada antes de exportar todas sus evidencias.

```sh
./daytwobench view "$RUN_ID" --list
./daytwobench export-bundle "$RUN_ID" result.tar.gz
./daytwobench verify-bundle result.tar.gz
```

La verificación estática comprueba la integridad interna del paquete. Para cotejar la huella necesitas un registro independiente y de confianza. Ninguna de las dos comprobaciones demuestra quién creó un archivo sin firmar.

Para una [reevaluación independiente](docs/agent-cli.md#portable-evidence-and-independent-verification), proporciona la misma pista de confianza y usa `--regrade`. El entorno aislado ejecuta los evaluadores sin conexión y sin llamar a ningún modelo.

## Aislamiento, privacidad y coste

- Revisa el código de la pista antes de ejecutarlo. Elige explícitamente Seatbelt o Docker y resuelve los fallos de aislamiento antes de continuar.
- Guarda las credenciales en el anfitrión y mantén privados los directorios de ejecución. Revisa el código y las conversaciones antes de compartir evidencias.
- Las ejecuciones reales, los reintentos y las evaluaciones opcionales pueden generar cargos. Una petición puede superar el presupuesto antes de que se notifique su consumo.

## Guías

- [CLI, decisiones y ejecuciones largas](docs/agent-cli.md)
- [Pistas, importación y puntuación](docs/tracks.md)
- [Paquetes de flujos y herramientas](workflows/README.md)
- [Modelos y precios](models/README.md)
- [Clientes de ejecución de agentes](harnesses/README.md)
- [Forge y comprobantes del anfitrión](docs/forge.md)
- [Aislamiento con Docker](docs/docker.md)

## Para mantenedores

Consulta la [guía de contribución](AGENTS.md#content-and-verification) para conocer las comprobaciones locales de publicación y la cobertura de CI.

```sh
pnpm test:release
pnpm provenance:verify
pnpm package:source
```

El archivo de código fuente y su suma SHA-256 se generan en `release/`. El paquete excluye las ejecuciones locales, las credenciales y las dependencias instaladas.
