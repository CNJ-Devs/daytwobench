import { describe, expect, it } from 'vitest';
import { parsePort } from '../src/core/port.js';

describe('TCP ports', () => {
  it('accepts every port in the inclusive range as a number and decimal string', () => {
    for (let port = 1; port <= 65535; port++) {
      if (parsePort(port) !== port || parsePort(String(port)) !== port) {
        throw new Error('Rejected valid TCP port ' + port);
      }
    }
    expect(parsePort('00001')).toBe(1);
  });

  it('rejects out-of-range values and input that only coerces to a valid port', () => {
    for (const value of [0, -1, 65536, 1.5, NaN, Infinity, -Infinity, null, undefined, true, [80],
      '', ' ', '0', '-1', '+1', '65536', '1.5', '4e3', '0x50', '80 ', '80\n', '8x']) {
      expect(parsePort(value)).toBeUndefined();
    }
  });
});
