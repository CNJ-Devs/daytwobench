// Copied into the image on its own. Keep routes, limits and field validation in sync
// with docker-provider.ts, model-contract.ts and harness-registry.ts.
// The only connection to the host is the attached Docker stdio stream.
// Separate pipes keep agent output out of the request stream.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import fs from 'node:fs';
import http from 'node:http';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const limit = 16 * 1024 * 1024;
const send = frame => process.stdout.write(JSON.stringify(frame) + '\n');

export function codexArgs(init, port) {
  const args = ['exec', '--sandbox', 'danger-full-access'];
  if (init.resume) {
    if (typeof init.resume !== 'string' || init.resume.startsWith('-')) throw new Error();
    args.push('resume', init.resume);
  }
  const provider = {
    name: 'DayTwoBench', base_url: 'http://127.0.0.1:' + port, wire_api: 'responses',
    requires_openai_auth: false, supports_websockets: false,
  };
  args.push('-m', init.model, '-c', 'model_reasoning_effort=' + JSON.stringify(init.effort),
    '-c', 'model_provider="daytwobench"', '-c', 'approval_policy="never"',
    '-c', 'features.hooks=false', '-c', 'features.skip_host_skill_discovery=true',
    '--disable', 'defer_async_user_messaging',
    '-c', 'shell_environment_policy.inherit="all"');
  for (const [key, value] of Object.entries(provider)) {
    args.push('-c', 'model_providers.daytwobench.' + key + '=' + JSON.stringify(value));
  }
  if (init.verbosity) {
    if (!['low', 'medium', 'high'].includes(init.verbosity)) throw new Error('Invalid verbosity.');
    args.push('-c', 'model_verbosity=' + JSON.stringify(init.verbosity));
  }
  if (init.serviceTier) {
    if (init.serviceTier !== 'fast') throw new Error('Invalid model speed.');
    args.push('-c', 'service_tier="fast"');
  }
  if (init.reasoningSummary) {
    if (!['none', 'auto', 'concise', 'detailed'].includes(init.reasoningSummary)) throw new Error('Invalid reasoning summary.');
    args.push('-c', 'model_reasoning_summary=' + JSON.stringify(init.reasoningSummary));
  }
  if (init.skipGit) args.push('--skip-git-repo-check');
  if (init.ephemeral) args.push('--ephemeral');
  return [...args, '--json', '-'];
}

function environment() {
  const uid = process.getuid();
  const gid = process.getgid();
  if (!uid || !gid) throw new Error();
  // A host UID (especially on macOS) may have no entry in the image.
  const home = fs.mkdtempSync('/tmp/d2b-agent-');
  fs.writeFileSync(home + '/passwd', 'agent:x:' + uid + ':' + gid + ':Agent:' + home + ':/bin/bash\n');
  fs.writeFileSync(home + '/group', 'agent:x:' + gid + ':\n');
  return {
    ...process.env, HOME: home, SHELL: '/bin/bash', USER: 'agent', LOGNAME: 'agent',
    LD_PRELOAD: '/usr/local/lib/libnss_wrapper.so', NSS_WRAPPER_PASSWD: home + '/passwd',
    NSS_WRAPPER_GROUP: home + '/group', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
    npm_config_offline: 'true', LANG: 'C.UTF-8',
    XDG_CONFIG_HOME: home + '/config', XDG_DATA_HOME: home + '/data',
  };
}

function reject(res, status) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end('{"error":{"message":"Model request unavailable."}}');
}

const routes = {
  'anthropic-messages': ['/v1/messages', '/v1/messages?beta=true'],
  'openai-chat': ['/v1/chat/completions'],
  'openai-responses': ['/v1/responses'],
  'offline': [],
  'codex-cli': ['/responses', '/responses/compact'],
};

/** @param {NodeJS.ProcessEnv & { HOME: string }} [base] */
export function externalCommand(init, port, base = environment()) {
  const { harness: spec, model, resume } = init;
  if (!spec || !Object.hasOwn(routes, spec.protocol) || spec.protocol === 'codex-cli' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,79}$/.test(spec.executable) ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(model) ||
      (resume != null && !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,191}$/.test(resume))) throw new Error('Invalid external turn.');
  const root = base.DAYTWOBENCH_AGENT_HOME ?? base.HOME;
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...base, HOME: root, XDG_CONFIG_HOME: root + '/config', XDG_DATA_HOME: root + '/data',
    XDG_STATE_HOME: root + '/state', XDG_CACHE_HOME: root + '/cache',
    CLAUDE_CONFIG_DIR: root + '/claude', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_LSP_DOWNLOAD: '1', OPENCODE_DISABLE_SHARE: '1',
    OPENCODE_DISABLE_EXTERNAL_PLUGINS: '1',
  };
  const origin = 'http://127.0.0.1:' + port;
  const url = spec.protocol === 'anthropic-messages' ? origin : origin + '/v1';
  // Some clients refuse to start with an empty key. This inert literal has
  // no authority. The listener discards all incoming authorization headers.
  const placeholder = 'offline-stdio-bridge';
  if (spec.providerEnv) {
    if (!/^[A-Z][A-Z0-9_]*_(BASE_URL|API_BASE|ENDPOINT)$/.test(spec.providerEnv.baseUrl)) throw new Error();
    env[spec.providerEnv.baseUrl] = url;
    if (spec.providerEnv.apiKey) {
      if (!/^[A-Z][A-Z0-9_]*_(API_KEY|TOKEN)$/.test(spec.providerEnv.apiKey)) throw new Error();
      env[spec.providerEnv.apiKey] = placeholder;
    }
  }
  if (spec.id === 'opencode') {
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      enabled_providers: ['studio'], autoupdate: false, share: 'disabled',
      provider: { studio: { npm: '@ai-sdk/openai-compatible', name: 'Studio', options: { baseURL: url, apiKey: placeholder },
        models: { [model]: { name: model } } } },
      permission: { webfetch: 'deny', websearch: 'deny', external_directory: 'deny' },
    });
  }
  const args = [...spec.args, ...(resume ? spec.resumeArgs : [])].map(arg =>
    arg.replaceAll('{{model}}', model).replaceAll('{{sessionId}}', resume ?? '').replaceAll('{{baseUrl}}', url));
  return { command: '/usr/local/bin/' + spec.executable, args, env };
}

export function listener(emit, protocol = 'codex-cli') {
  const active = new Map();
  let seq = 0, reading = 0;
  async function request(req, res) {
    if (req.method !== 'POST' || !Object.hasOwn(routes, protocol) || !routes[protocol].includes(req.url)) return reject(res, 403);
    if (req.headers['content-encoding'] || reading + active.size >= 8) return reject(res, 400);
    // Reserve the slot before the first await so simultaneous uploads cannot bypass the limit.
    reading++;
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) return reject(res, 413);
        chunks.push(chunk);
      }
    } finally { reading--; }
    if (res.destroyed) return;
    const id = ++seq;
    active.set(id, res);
    res.on('close', () => {
      if (active.delete(id)) emit({ type: 'cancel', id });
    });
    const route = req.url === '/v1/messages?beta=true' ? '/v1/messages' : req.url;
    emit({ type: 'request', method: 'POST', id, path: route, body: Buffer.concat(chunks).toString('utf8') });
  }

  async function receive(frame) {
    const res = active.get(frame.id);
    if (!res) return;
    if (frame.type === 'start') {
      res.writeHead(200, { 'content-type': frame.stream ? 'text/event-stream' : 'application/json' });
    } else if (frame.type === 'data') {
      if (!res.write(frame.data) && !res.destroyed) {
        await new Promise(resolve => {
          const ready = () => {
            res.off('drain', ready);
            res.off('close', ready);
            resolve();
          };
          res.once('drain', ready);
          res.once('close', ready);
        });
      }
    } else {
      active.delete(frame.id);
      if (frame.type === 'end') res.end();
      else reject(res, frame.status || 502);
    }
  }
  return { request, receive };
}

async function output(stream, type) {
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  stream.once('close', () => lines.close());
  for await (const line of lines) {
    if (!send({ type, line })) await once(process.stdout, 'drain');
  }
}

export async function relayTurn(child, prompt) {
  // A successful exit cannot vouch for a truncated prompt.
  const input = finished(child.stdin, { readable: false });
  let drain;
  // 'close' waits for every inherited descriptor. End the readers after a short
  // grace period so readline also emits a final line without a newline.
  const startDrain = () => {
    drain = setTimeout(() => {
      child.stdin.destroy();
      for (const pipe of [child.stdout, child.stderr]) if (!pipe.destroyed) pipe.push(null);
    }, 150);
  };
  child.once('exit', startDrain);
  try {
    const exit = once(child, 'exit');
    child.stdin.end(prompt);
    const [[code]] = await Promise.all([exit, input, output(child.stdout, 'stdout'), output(child.stderr, 'stderr')]);
    return code ?? 1;
  } finally {
    child.off('exit', startDrain);
    clearTimeout(drain);
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    if (child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
}

async function main() {
  let bridge;
  let child;
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const frame = JSON.parse(line);
    if (child) {
      await bridge.receive(frame);
      continue;
    }
    if (frame.type !== 'init') throw new Error();
    bridge = listener(send, frame.harness?.protocol);
    const server = http.createServer((req, res) => {
      bridge.request(req, res).catch(() => reject(res, 502));
    });
    server.maxConnections = 16;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    const invocation = frame.harness ? externalCommand(frame, port) :
      { command: '/usr/local/bin/codex', args: codexArgs(frame, port), env: environment() };
    child = spawn(invocation.command, invocation.args, {
      env: invocation.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'], shell: false,
    });
    relayTurn(child, frame.prompt)
      .then(code => process.stdout.write('', () => process.exit(code)))
      .catch(() => process.exit(1));
  }
  // EOF also ends a turn when the host disconnects unexpectedly.
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => process.exit(1));
}
