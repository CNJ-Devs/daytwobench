import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from '../src/index';
import { HTTPException } from '../src/http-exception';
import { cors } from '../src/middleware/cors/index';
import { etag } from '../src/middleware/etag/index';
import { secureHeaders } from '../src/middleware/secure-headers/index';
import { bodyLimit } from '../src/middleware/body-limit/index';
import { requestId } from '../src/middleware/request-id/index';
import { bearerAuth } from '../src/middleware/bearer-auth/index';
import { getCookie, setCookie } from '../src/helper/cookie/index';

test('Hono basic GET, POST, JSON, and text responses', async () => {
  const app = new Hono();
  app.get('/text', (c) => c.text('hello hono'));
  app.post('/echo', async (c) => c.json(await c.req.json(), 201));

  const r1 = await app.request('/text');
  assert.equal(r1.status, 200);
  assert.equal(await r1.text(), 'hello hono');

  const r2 = await app.request('/echo', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ping: 'pong' }),
  });
  assert.equal(r2.status, 201);
  assert.deepEqual(await r2.json(), { ping: 'pong' });
});

test('Hono path params, optional segments, and wildcard matching', async () => {
  const app = new Hono();
  app.get('/tenants/:tenant/items/:id', (c) => c.json(c.req.param()));
  app.get('/files/*', (c) => c.text(c.req.path));

  const r1 = await app.request('/tenants/acme/items/42');
  assert.deepEqual(await r1.json(), { tenant: 'acme', id: '42' });

  const r2 = await app.request('/files/a/b/c.txt');
  assert.equal(await r2.text(), '/files/a/b/c.txt');
});

test('Hono sub-router composition via route() and basePath()', async () => {
  const sub = new Hono().basePath('/v1');
  sub.get('/status', (c) => c.json({ ok: true }));
  const root = new Hono();
  root.route('/api', sub);

  const res = await root.request('/api/v1/status');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test('Hono HTTPException and custom onError handler', async () => {
  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return c.json({ code: err.status, msg: err.message }, err.status);
    }
    return c.json({ code: 500 }, 500);
  });
  app.get('/boom', () => {
    throw new HTTPException(418, { message: 'teapot' });
  });

  const res = await app.request('/boom');
  assert.equal(res.status, 418);
  assert.deepEqual(await res.json(), { code: 418, msg: 'teapot' });
});

test('Hono middleware onion execution order', async () => {
  const order: string[] = [];
  const app = new Hono();
  app.use('*', async (_c, next) => {
    order.push('m1:before');
    await next();
    order.push('m1:after');
  });
  app.use('*', async (_c, next) => {
    order.push('m2:before');
    await next();
    order.push('m2:after');
  });
  app.get('/seq', (c) => {
    order.push('handler');
    return c.text('ok');
  });

  await app.request('/seq');
  assert.deepEqual(order, ['m1:before', 'm2:before', 'handler', 'm2:after', 'm1:after']);
});

test('Hono notFound handler returns custom 404 JSON', async () => {
  const app = new Hono();
  app.notFound((c) => c.json({ error: 'missing' }, 404));
  const res = await app.request('/nope');
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'missing' });
});

test('Hono cors middleware handles preflight and origin headers', async () => {
  const app = new Hono();
  app.use('*', cors({ origin: 'https://corp.example' }));
  app.get('/data', (c) => c.json({ ok: true }));

  const pre = await app.request('/data', {
    method: 'OPTIONS',
    headers: { Origin: 'https://corp.example', 'Access-Control-Request-Method': 'GET' },
  });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'https://corp.example');
});

test('Hono etag middleware emits ETag and supports 304', async () => {
  const app = new Hono();
  app.use('*', etag());
  app.get('/doc', (c) => c.text('stable content'));

  const r1 = await app.request('/doc');
  const tag = r1.headers.get('etag');
  assert.ok(tag);

  const r2 = await app.request('/doc', { headers: { 'If-None-Match': tag } });
  assert.equal(r2.status, 304);
});

test('Hono secureHeaders middleware sets standard hardening headers', async () => {
  const app = new Hono();
  app.use('*', secureHeaders());
  app.get('/safe', (c) => c.text('ok'));

  const res = await app.request('/safe');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('Hono bodyLimit middleware rejects oversized payloads with 413', async () => {
  const app = new Hono();
  app.post('/upload', bodyLimit({ maxSize: 10 }), async (c) => c.text(await c.req.text()));

  const ok = await app.request('/upload', { method: 'POST', body: '12345' });
  assert.equal(ok.status, 200);

  const tooBig = await app.request('/upload', { method: 'POST', body: '123456789012345' });
  assert.equal(tooBig.status, 413);
});

test('Hono requestId middleware propagates or generates X-Request-Id', async () => {
  const app = new Hono();
  app.use('*', requestId());
  app.get('/id', (c) => c.text(c.get('requestId')));

  const r1 = await app.request('/id');
  assert.ok((await r1.text()).length > 0);
  const r2 = await app.request('/id', { headers: { 'X-Request-Id': 'custom-id-1' } });
  assert.equal(await r2.text(), 'custom-id-1');
});

test('Hono bearerAuth middleware validates tokens', async () => {
  const app = new Hono();
  app.use('/priv/*', bearerAuth({ token: 'secret-token' }));
  app.get('/priv/me', (c) => c.text('ok'));

  const denied = await app.request('/priv/me');
  assert.equal(denied.status, 401);
  const allowed = await app.request('/priv/me', { headers: { Authorization: 'Bearer secret-token' } });
  assert.equal(allowed.status, 200);
});

test('Hono cookie helpers set and read cookies', async () => {
  const app = new Hono();
  app.get('/set', (c) => {
    setCookie(c, 'session', 'abc123', { httpOnly: true });
    return c.text('set');
  });
  app.get('/get', (c) => c.text(getCookie(c, 'session') ?? 'none'));

  const s = await app.request('/set');
  assert.ok((s.headers.get('set-cookie') ?? '').includes('session=abc123'));
  const g = await app.request('/get', { headers: { Cookie: 'session=abc123' } });
  assert.equal(await g.text(), 'abc123');
});

test('Hono query parsing supports single and multi-value keys', async () => {
  const app = new Hono();
  app.get('/q', (c) => c.json({ a: c.req.query('a'), tags: c.req.queries('tag') }));

  const res = await app.request('/q?a=1&tag=x&tag=y');
  assert.deepEqual(await res.json(), { a: '1', tags: ['x', 'y'] });
});

test('Hono context variables isolate per request', async () => {
  const app = new Hono<{ Variables: { trace: string } }>();
  app.use('*', async (c, next) => {
    c.set('trace', c.req.header('x-t') ?? 'none');
    await next();
  });
  app.get('/ctx', (c) => c.text(c.get('trace')));

  const [r1, r2] = await Promise.all([
    app.request('/ctx', { headers: { 'x-t': 'one' } }),
    app.request('/ctx', { headers: { 'x-t': 'two' } }),
  ]);
  assert.equal(await r1.text(), 'one');
  assert.equal(await r2.text(), 'two');
});

test('Hono handles multiple HTTP methods on same route', async () => {
  const app = new Hono();
  app.get('/res', (c) => c.text('G'));
  app.post('/res', (c) => c.text('P'));
  app.delete('/res', (c) => c.text('D'));

  assert.equal(await (await app.request('/res')).text(), 'G');
  assert.equal(await (await app.request('/res', { method: 'POST' })).text(), 'P');
  assert.equal(await (await app.request('/res', { method: 'DELETE' })).text(), 'D');
});
