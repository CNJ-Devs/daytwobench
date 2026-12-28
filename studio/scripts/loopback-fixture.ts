import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import http, { type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isRecord, readUtf8 } from '../src/core/input.js';
import { createIsolatedCodexHome } from '../src/core/codex-home.js';

export function fixtureHome(root: string, targetDir: string, base: string, model: string) {
  const sourceCodexHome = path.join(root, 'fixture');
  fs.mkdirSync(sourceCodexHome);
  fs.writeFileSync(path.join(sourceCodexHome, 'config.toml'),
    'model_provider="fixture"\n[model_providers.fixture]\nname="Fixture"\nbase_url="' + base + '"\n');
  createIsolatedCodexHome({ targetDir, sourceCodexHome, model, reasoningEffort: 'low' });
}

type Answer = (res: ServerResponse, request: Record<string, unknown>, body: string) => void;

export function loopbackFixture(route: string, answer: Answer, key?: string) {
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== route || (key && req.headers.authorization !== 'Bearer ' + key)) {
      res.writeHead(key ? 403 : 404).end();
      return;
    }
    try {
      const body = await readUtf8(req, 16 * 1024 * 1024, () => new Error('Fixture request too large.'));
      const request = JSON.parse(body);
      if (!isRecord(request)) throw new Error('Expected an object.');
      answer(res, request, body);
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  return {
    async listen() {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

// Keep the simulated provider independent of the adapter being exercised.
export function streamReply(res: ServerResponse, call: number, reply: { cmd: string } | { text: string },
  inputTokens: number, outputTokens: number) {
  const id = 'resp_' + call;
  const item = 'cmd' in reply
    ? { type: 'function_call', name: 'exec_command', id: 'fc_' + call, call_id: 'call_' + call,
        arguments: JSON.stringify(reply), status: 'completed' }
    : { type: 'message', id: 'msg_' + call, role: 'assistant', phase: 'final_answer', status: 'completed',
        content: [{ type: 'output_text', text: reply.text, annotations: [] }] };
  const usage = { input_tokens: inputTokens, input_tokens_details: { cached_tokens: 0 }, output_tokens: outputTokens,
    output_tokens_details: { reasoning_tokens: 0 }, total_tokens: inputTokens + outputTokens };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  let seq = 0;
  function emit(type: string, data: object) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, sequence_number: ++seq, ...data }) + '\n\n');
  }
  emit('response.created', { response: { id, status: 'in_progress' } });
  const pending = 'cmd' in reply ? { arguments: '' } : { content: [] };
  emit('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', ...pending } });
  emit('response.output_item.done', { output_index: 0, item });
  emit('response.completed', { response: { id, status: 'completed', output: [item], usage } });
  res.end();
}
