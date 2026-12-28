import { chartColors } from './publication-figures.js';

export const siteStyle = `
* { box-sizing: border-box; }
html { color-scheme: light; --paper: #fff; --ink: #16181c; --quiet: #545d67; --wash: #f5f6f6; --soft: #edf0ef;
  --edge: #d9dfe0; --grid: #dce1e3; --accent: #af351e; --focus: #006b9d; --ok: #11604d; --okbg: #e3f4ed;
  --warning: #85420b; --warningbg: #fff0db; --red: #9b2d27; --redbg: #ffebe6; }
html.dark { color-scheme: dark; --paper: #1d2024; --ink: #f4f4f5; --quiet: #bcc2ca; --wash: #121416;
  --soft: #30353b; --edge: #40464c; --grid: #464a50; --accent: #ff947d; --focus: #85ceff; --ok: #8be3c1;
  --okbg: #123c30; --warning: #ffce8c; --warningbg: #49351b; --red: #ffb1a5; --redbg: #4c2322; ${chartColors} }
body { margin: 0; font: 14px/1.5 -apple-system, BlinkMacSystemFont, Segoe UI, system-ui, sans-serif;
  background: var(--wash); color: var(--ink); font-variant-numeric: tabular-nums; }
.wrap { width: min(1176px, 100% - clamp(32px, 9vw, 112px)); margin-inline: auto; min-width: 0; }
header { border-bottom: 1px solid var(--edge); background: var(--paper); }
.top, .brand, .utils, .title, .section-head, .filters, .switcher, .line, .badges, .result-info, .metrics,
  .run-block summary, #languages {
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.top, .title, .section-head, .run-block summary, .result-info { justify-content: space-between; }
.top { min-height: 64px; padding-block: 10px; }
.mark-dark, html.dark .mark-light { display: none; }
html.dark .mark-dark { display: block; }
.brand { font-size: 18px; font-weight: 690; letter-spacing: -.035em; gap: 7px; margin-left: -4px; }
.utils { gap: 15px; max-width: 100%; }
#languages { gap: 2px; }
#theme { display: grid; place-items: center; width: 34px; height: 34px; padding: 0; border: 1px solid var(--edge); }
button, a, summary { touch-action: manipulation; }
button { border: 1px solid transparent; background: none; border-radius: 6px; color: inherit; cursor: pointer;
  font: inherit; font-weight: 540; font-size: 13px; line-height: 1.35; padding: 7px 11px; max-width: 100%;
  overflow-wrap: anywhere; }
button:hover, button[aria-pressed=true] { background: var(--soft); }
button[aria-pressed=true] { font-weight: 680; color: var(--accent); }
button:focus-visible, a:focus-visible, [tabindex]:focus-visible, summary:focus-visible {
  outline: 3px solid var(--focus); outline-offset: 2px; }
#skip { position: fixed; inset: 6px auto auto 12px; transform: translateY(-200%); padding: 10px 16px;
  border-radius: 8px; background: var(--ink); color: var(--paper); z-index: 2; }
#skip:focus { transform: none; }
main { padding-block: 36px 68px; outline: none; }
h1, h2, h3, p { margin: 0; overflow-wrap: anywhere; }
h1 { font-size: clamp(27px, 3.2vw, 37px); letter-spacing: -.045em; font-weight: 660; line-height: 1.18; }
h2 { font-size: 18px; letter-spacing: -.025em; line-height: 1.32; font-weight: 645; }
h3 { font-size: 15px; font-weight: 630; letter-spacing: -.013em; }
small, p, figcaption, .hint { color: var(--quiet); font-size: 13px; }
code, pre { font: 12px/1.65 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow-wrap: anywhere;
  white-space: pre-wrap; }
.title { gap: 20px; margin-bottom: 23px; }
.badges { margin-top: 12px; }
.badge, .status { display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  background: var(--soft); color: var(--quiet); font-size: 12px; padding: 4px 9px; border-radius: 5px;
  font-weight: 560; line-height: 1.48; overflow-wrap: anywhere; max-width: 100%; }
.badge::before { content: ''; height: 6px; width: 6px; border-radius: 50%; flex: none; background: currentColor; }
.official_unmodified, .pass { color: var(--ok); background: var(--okbg); }
.mixed, .official_benchmark_custom_contender { color: var(--warning); background: var(--warningbg); }
.fail { color: var(--red); background: var(--redbg); }
.metrics { gap: 0; margin: 0; }
.metrics div { border-left: 1px solid var(--edge); margin-left: 25px; padding-left: 25px; display: flex;
  flex-direction: column-reverse; }
.metrics div:first-child { border: none; margin: 0; padding: 0; }
dt { font-size: 12px; color: var(--quiet); }
dd { font-size: 24px; font-weight: 620; line-height: 1.3; letter-spacing: -.035em; margin: 0; }
.filters { gap: 6px; margin: 0 0 16px; }
.filters button { border-radius: 16px; background: var(--paper); border-color: var(--edge); }
.filters button[aria-pressed=true] { color: var(--paper); background: var(--ink); border-color: var(--ink); }
.box, .plots figure, .run-block { min-width: 0; background: var(--paper); border: 1px solid var(--edge);
  border-radius: 12px; margin: 0 0 19px; }
.section-head { gap: 14px; padding: 18px 21px; }
.section-head p, .intro p { margin-top: 5px; }
.switcher { gap: 4px; background: var(--wash); border: 1px solid var(--edge); border-radius: 8px; padding: 3px; }
.switcher button[aria-pressed=true] { background: var(--paper); color: var(--ink); border-color: var(--edge);
  box-shadow: 0 1px 2px #0000000a; }
.scroll { overflow: auto; max-width: 100%; border-radius: 0 0 11px 11px; }
table { width: 100%; border-collapse: collapse; }
td, th { padding: 12px 21px; text-align: right; border-top: 1px solid var(--edge); white-space: nowrap; }
th { font-weight: 590; }
.measurements table { table-layout: fixed; }
.measurements th, .measurements td { white-space: normal; overflow-wrap: anywhere; }
.measurements thead th:first-child { width: clamp(210px, 34%, 360px); }
.run-values > .box { border: 0; border-radius: 0; margin: 0; border-bottom: 1px solid var(--edge); }
.run-values .scroll, .run-matrix .scroll { border-radius: 0; }
thead th { color: var(--quiet); font-size: 12px; font-weight: 550; background: var(--wash); letter-spacing: .01em; }
th:first-child, td:first-child { text-align: left; }
th[scope=row] .badge { display: flex; width: fit-content; margin-top: 5px; }
tbody tr:hover { background: var(--wash); }
td small { display: block; font-size: 12px; font-weight: 450; margin-top: 2px; }
.percent { font-size: 17px; letter-spacing: -.025em; font-weight: 640; }
.rate-line { display: inline-block; vertical-align: middle; height: 5px; width: 60px; background: var(--edge);
  border-radius: 6px; margin-right: 12px; overflow: hidden; }
.rate-line i { display: block; height: 100%; border-radius: 6px; background: var(--ok); }
.intro { margin: 30px 0 15px; }
.plots { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; margin-bottom: 16px; }
.plots figure { margin: 0; padding: 18px 20px; min-width: 0; }
.plots figure:last-child { grid-column: 1/-1; }
.plots svg { width: 100%; height: auto; display: block; max-height: 410px; color: var(--ink); }
.plots figure:last-child svg { max-width: 880px; margin-inline: auto; }
.plots figcaption { margin: 5px 0 16px; min-height: 2.9em; }
.plots figure:last-child figcaption { min-height: 0; }
summary { cursor: pointer; font-weight: 570; padding: 14px 20px; overflow-wrap: anywhere; }
summary:hover { color: var(--accent); }
.run-block { margin-bottom: 10px; }
.run-block summary { gap: 11px; font-size: 14px; }
.run-block summary::before { content: '›'; font-size: 23px; line-height: 1; width: 13px; text-align: center;
  color: var(--quiet); }
.run-block[open] > summary::before { transform: rotate(90deg); }
.run-block summary .line { flex: 1; min-width: 0; }
.run-block summary .line > * { overflow-wrap: anywhere; min-width: 0; }
.run-block[open] > summary, .verification { border-bottom: 1px solid var(--edge); }
.verification { padding: 14px 21px; display: grid; gap: 9px; }
.verification code { color: var(--quiet); }
.copy { border: 1px solid var(--edge); display: inline-flex; align-items: center; gap: 6px;
  background: var(--paper); }
.copy:hover { border-color: var(--ink); }
.result-info { gap: 10px; padding: 14px 21px; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; min-width: 0; }
.command { width: 100%; user-select: all; overflow-wrap: anywhere; white-space: pre-wrap; color: var(--ink); }
.verification:has(.command) { border-bottom: 0; }
.message { color: var(--ok); font-size: 13px; }
.sr { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; white-space: nowrap; }
@media (max-width: 850px) {
  .plots { grid-template-columns: minmax(0, 1fr); }
  .plots figcaption { min-height: 0; }
  .utils { gap: 8px; }
  #languages button { padding: 7px; }
  .metrics div { padding-left: 17px; margin-left: 17px; }
}
@media (max-width: 570px) {
  .top { padding-block: 12px; }
  .utils { justify-content: space-between; width: 100%; }
  #languages { flex: 1; min-width: 0; }
  #languages button { padding: 6px; font-size: 12px; }
  .plots figure, .section-head, .result-info, .verification, summary { padding: 14px; }
  td, th { padding: 10px 14px; }
  .switcher { align-items: stretch; width: 100%; }
  .switcher button { flex: auto; text-align: center; }
  main { padding-top: 21px; }
  .run-block summary .line { flex-basis: 80%; }
  .badge { white-space: normal; }
  .metrics { gap: 5px; }
  .metrics div { margin-left: 8px; padding-left: 13px; }
  .metrics dt { max-width: 125px; }
  .plots svg { min-width: 530px; }
  .plots .scroll { border-radius: 0; }
  .title { gap: 15px; }
}
@media print {
  .measurements table { min-width: 0 !important; }
  body { background: #fff; color: #111; }
  button, .utils, .filters { display: none; }
  .box, figure, tr { break-inside: avoid; }
  .scroll { overflow: visible; }
  td, th { white-space: normal; padding: 4px; }
}
`;
