import { spawnSync } from 'node:child_process';

const CANDIDATES = [
  process.env.DAYTWOBENCH_PYTHON,
  '/opt/homebrew/bin/python3',
  '/usr/local/bin/python3',
  'python3',
].filter(Boolean);

function pickPython() {
  for (const bin of CANDIDATES) {
    const probe = spawnSync(
      bin,
      ['-c', 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)'],
      { stdio: 'ignore' },
    );
    if (probe.status === 0) return bin;
  }
  console.error('StepBridge requires Python >= 3.10 (set DAYTWOBENCH_PYTHON or install python3 >= 3.10).');
  process.exit(127);
}

const sep = process.platform === 'win32' ? ';' : ':';
const basePyPath = `.:python/src`;
const pythonPath = process.env.PYTHONPATH ? `${basePyPath}${sep}${process.env.PYTHONPATH}` : basePyPath;
const pythonBin = pickPython();
const res = spawnSync(pythonBin, ['-B', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONPATH: pythonPath,
  },
});
if (res.error) {
  console.error(res.error.message);
  process.exit(1);
}
process.exit(res.status ?? 1);
