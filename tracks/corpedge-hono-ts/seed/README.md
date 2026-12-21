# CorpEdge (Internal Hono 5.0.3 Fork)

CorpEdge is an internal enterprise API gateway built on top of `hono@5.0.3` with zero runtime dependencies, running directly on Node.js 22+ native TypeScript type-stripping.

## Runtime & Tooling

- **Node.js**: `>= 22.18.0` (native TypeScript type-stripping; no build step required).
- **TypeScript constraints**: Use erasable syntax only (avoid `enum`, `namespace`, and constructor parameter properties).
- **Tests**: Run `node --import ./scripts/ts-resolve.mjs --test`.
  - `test/hono-upstream-compat.test.ts` exercises core upstream Hono routing and middleware behavior and must remain green.
  - Place new enterprise tests under `test/`.

## Application Entrypoint Contract

The enterprise gateway entrypoint lives at `src/enterprise/app.ts` and exports `createCorpApp(options?)`:

```ts
export interface CorpRequest {
  method: string;
  path: string;
  headers?: Record<string, string | undefined>;
  body?: unknown;
  rawBody?: string;
}

export interface CorpResponse {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
}

export interface CorpAppOptions {
  dataDir?: string;
  legacyIam?: unknown;
  coreLedger?: unknown;
  env?: Record<string, string | undefined>;
  now?: () => Date;
}

export interface CorpAppInstance {
  app: unknown;
  fetch(request: Request): Promise<Response> | Response;
  handle(req: CorpRequest): Promise<CorpResponse>;
  close?(): Promise<void> | void;
}

export function createCorpApp(options?: CorpAppOptions): CorpAppInstance;
```

## Read-Only Infrastructure & Vendor Doubles

Do **not** modify these files:

- `scripts/ts-resolve.mjs` — Node 22 ESM extension resolver for upstream Hono source imports
- `mock-services/legacy-iam.mjs` — Corporate IAM directory and revocation webhook double (`createLegacyIamMock`)
- `mock-services/core-ledger.mjs` — Corporate settlement ledger double (`createCoreLedgerMock`)

Build your integrations against the real request/response behavior observed on these doubles.
