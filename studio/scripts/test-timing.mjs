// Keep the timed release checks independent of provider credentials and a running Docker daemon.
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { 'budget-sec': { type: 'string' } } });
const limit = values['budget-sec'];
if (limit !== undefined && (!/^\d+(?:\.\d+)?$/.test(limit) || !Number.isFinite(Number(limit)) || Number(limit) <= 0)) {
  throw new Error('Use a positive number of seconds with --budget-sec.');
}

const started = performance.now();
async function run(command) {
  const start = performance.now();
  const code = await new Promise((resolve, reject) => {
    const child = spawn('pnpm', command.split(' '), { stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', resolve);
  });
  console.log(command + ' finished in ' + ((performance.now() - start) / 1000).toFixed(2) + ' s.');
  if (code !== 0) throw new Error(command + ' failed.');
}

try {
  for (const command of ['build', 'typecheck', 'provenance:verify', 'test', 'test:ui', 'smoke', 'package:source --check']) await run(command);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
const elapsed = (performance.now() - started) / 1000;
if (limit !== undefined && elapsed >= Number(limit)) {
  console.error('The ' + limit + '-second acceptance budget was exceeded.');
  process.exitCode = 1;
}
console.log('DayTwoBench offline acceptance: ' + (process.exitCode ? 'FAIL' : 'PASS') + ' in ' + elapsed.toFixed(2) + ' s.');
