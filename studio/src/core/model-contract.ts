import type { HarnessModel, HttpModel, ModelRecord } from './models.js';
import { parsePort } from './port.js';

export type ModelBinding = Pick<ModelRecord, 'runner'> &
  Partial<Pick<HttpModel, 'bridge'> & Pick<HarnessModel, 'protocol' | 'harnesses'>>;

export const apiKeyEnvPattern = /^[A-Z][A-Z0-9_]{1,110}_(?:KEY|TOKEN|SECRET)$/;

// The browser can validate the destination and show the origin without reading any host secrets.
export function modelEndpoint(input: unknown) {
  if (typeof input !== 'string') return;
  const text = input.trim();
  try {
    const url = new URL(text);
    if (url.username || url.password || /[?#\\\s]/.test(text) || !/^https?:\/\//.test(text) ||
        (url.port && parsePort(url.port) === undefined)) return;
    if (url.protocol === 'http:' && !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) return;
    return { origin: url.origin, path: decodeURIComponent(url.pathname), decoded: decodeURIComponent(text) };
  } catch { return; } // Invalid URLs and malformed percent escapes are both inadmissible.
}

type Parameter = ModelRecord['paramsSchema']['properties'][string];
export function matchesParameter(spec: Parameter, value: unknown) {
  if (spec.enum && !spec.enum.some(item => item === value)) return false;
  if (spec.type === 'integer' ? !Number.isSafeInteger(value) : typeof value !== spec.type) return false;
  return typeof value !== 'number' || (Number.isFinite(value) &&
    value >= (spec.minimum ?? -Infinity) && value <= (spec.maximum ?? Infinity));
}

export const cliChoices = {
  verbosity: ['low', 'medium', 'high'],
  reasoningSummary: ['none', 'auto', 'concise', 'detailed'],
  serviceTier: ['default', 'fast'],
};

// Both provider responses and harness events can map fields inside arrays.
export function readField(value: unknown, path?: string): unknown {
  if (!path) return;
  for (const key of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

export const tokenCount = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
