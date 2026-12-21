import type { Hono } from '../index';
import { HONO_VERSION, type CorpEnvConfig } from './config';

export function registerHealthRoutes(app: Hono, config: CorpEnvConfig) {
  app.get('/healthz', (c) => {
    return c.json({ status: 'ok', service: 'corpedge', port: config.port });
  });

  app.get('/corp/info', (c) => {
    return c.json({ name: 'corpedge', honoVersion: HONO_VERSION, region: config.region });
  });
}
