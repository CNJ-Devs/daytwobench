import { describe, expect, it } from 'vitest';
import { parsePort } from '../src/core/port.js';

describe('TCP ports', () => {
  it('accepts the same browser-compatible ports as numbers and decimal strings', () => {
    let blocked = 0;
    for (let port = 1; port <= 65535; port++) {
      const parsed = parsePort(port);
      if (parsed === undefined) blocked++;
      if (parsed !== parsePort(String(port)) || parsed !== undefined && parsed !== port) {
        throw new Error('Inconsistent port parsing for ' + port);
      }
    }
    expect(blocked).toBe(82);
    expect(parsePort('00002')).toBe(2);
  });

  it('rejects out-of-range values and input that only coerces to a valid port', () => {
    for (const value of [0, -1, 65536, 1.5, NaN, Infinity, -Infinity, null, undefined, true, [80],
      '', ' ', '0', '-1', '+1', '65536', '1.5', '4e3', '0x50', '80 ', '80\n', '8x']) {
      expect(parsePort(value)).toBeUndefined();
    }
  });
});
