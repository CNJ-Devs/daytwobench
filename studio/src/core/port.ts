export const DEFAULT_STUDIO_PORT = 4179;

/** Parse a decimal TCP port without accepting signs, fractions or exponent notation. */
export function parsePort(value: unknown): number | undefined {
  const port = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535
    ? port : undefined;
}
