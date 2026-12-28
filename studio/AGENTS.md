# Working on DayTwoBench Studio

## Operating Studio

Follow the [CLI guide](docs/agent-cli.md) for benchmark requests. Present the plan and wait for confirmation before starting. The CLI handles setup, server discovery and links. For an authorized launch, share the returned live link before watching. Relay pending decisions in chat and submit only the person's answer. Keep operator actions separate from evaluated workflows.

## Repository boundary

Run Studio commands in `studio/`. The canonical contracts live in the parent repository under `schemas/`. Treat external catalogs as read-only. See [Using tracks](docs/tracks.md#select-a-catalog) for discovery, import and review. Select the bundled test set explicitly with `--tracks-dir ./tracks`. Store only tool-independent fixtures in the source distribution. Preserve existing wire identifiers and verified verdict bytes when display terminology changes.

## Benchmark invariants

- Keep task tickets, starting trees, Forge access, conversation policy and Forge delivery metadata symmetric across arms. Put workflow-specific instructions in the external declarative package. Keep the engine control free of framework instructions. Exercise the control prompt in tests.
- Only the host stages changes, creates commits, publishes checks and merges. Preserve the verified head, a two-parent mainline merge, the issue timeline and host receipts. Never loosen a failed check to make a run complete.
- Treat original runs and installed workflow packs as evidence. Work in disposable test directories. Preserve the commit and track digests when inspecting saved evidence.
- Keep personal configuration, auth, sessions, local workflow packs and run outputs out of source releases and shared diagnostics. Use the isolated home helpers for every Codex invocation. Bind only to loopback.
- Author code, identifiers, commit messages, profiles and source texts in English. Translate the README, UI and reports directly from English in the order `en`, `ja`, `ko`, `es`, `de`, `zh-CN`. Keep all keys, placeholders and metric semantics aligned.

## Frontend components

Reuse local controls in `web/src/components/ui/` and shared domain controls in `web/src/components/shared.tsx`. Pages own their data and events. Before importing a component, review its source, dependencies and license. Preserve local adaptations and keep one implementation per general control.

Use the shared Select for values and accessible menus for actions. Never use a native `<select>`. Preserve keyboard navigation, accessible names, chevron clearance, focus return and visible focus in both themes.

Keep Launcher pages discrete with no gesture capture, nested scrolling or offscreen tab stops.

## Content and verification

Show the current action, data and state first. Keep model, virtual PO, workflow and test settings in dedicated sheets and large logs or diffs behind named disclosures. Keep required decisions, validation errors, consequences and recovery controls near their actions. Avoid repeated headings, filler and decorative labels. Keep tabs, filters and selected evidence linkable. Resolve arm and metric selections through the shared view model. Keep the original verdict, audit, task denominators and evidence bundle intact. Support narrow screens and reduced motion.

The offline CI workflow in `.github/workflows/verify-studio.yml` builds both targets on macOS, checks types and provenance, then runs Vitest, smoke and source-package validation.

For a local release, run `pnpm test:release` to time the build, type checks, provenance verification, Vitest, browser tests, smoke with offline regrading and source package validation. Use `--budget-sec` for a local timing budget. Also run `pnpm check:docker` and `pnpm check:harnesses` with the [reviewed image](docs/docker.md). These container and browser checks run outside CI.

Check System, Light and Dark, live OS changes, keyboard interactions, errors and Forge links. The browser suite uses Playwright’s bundled Chromium by default. Set `DAYTWOBENCH_BROWSER` to select another installed Playwright channel, `DAYTWOBENCH_UI_PORT` to choose the disposable server port or `DAYTWOBENCH_SCREENSHOTS` to capture screenshots privately.

Keep the source archive allowlist and [third-party notices](THIRD_PARTY_NOTICES.md) current. Verify a fresh extraction with no local runs or workflow packs.
