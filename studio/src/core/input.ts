export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v) ?
    Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

// For mixed text and incomplete streams only. Required records use strict parsing.
export function optionalJson(text: string): unknown {
  try { return JSON.parse(text); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; }
}

// Enforce the wire limit before decoding. A UTF-8 code point can span chunks.
export async function readUtf8(stream: AsyncIterable<Uint8Array | string>, limit: number, tooLarge: () => Error, invalid?: () => Error) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const part of stream) {
    size += Buffer.byteLength(part);
    if (size > limit) throw tooLarge();
    chunks.push(Buffer.from(part));
  }
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, size)); }
  catch (error) { throw invalid?.() ?? error; }
}
