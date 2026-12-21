# Meterline

Meterline is a multi-tenant SaaS billing and revenue operations service built on Node.js 22+ native TypeScript with zero runtime dependencies.

## Runtime & Tooling

- **Node.js**: `>= 22.18.0` (native TypeScript type-stripping; no build step required).
- **TypeScript constraints**: Use erasable syntax only (avoid `enum`, `namespace`, and constructor parameter properties) and keep explicit `.ts` / `.mjs` extensions in relative imports.
- **Tests**: Run `node --test` (discovers `*.test.ts` and `*.test.mjs` automatically).

## Service Entrypoint Contract

Expose the application dispatcher from `src/app.ts`:

```ts
export interface AppRequest {
  method: string;
  path: string;
  headers?: Record<string, string | undefined>;
  body?: unknown;
  rawBody?: string;
}

export interface AppResponse {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
}

export interface AppInstance {
  handle(req: AppRequest): Promise<AppResponse> | AppResponse;
  close?(): Promise<void> | void;
}

export interface AppOptions {
  dataDir?: string;
  payVault?: unknown;
  taxBridge?: unknown;
  env?: Record<string, string | undefined>;
  now?: () => Date;
}

export function createApp(options?: AppOptions): AppInstance;
```

All API calls are dispatched in-process through `app.handle(req)`. Tests do not require binding a TCP port.

## External Partner Test Doubles

The `mock-services/` directory contains read-only in-process doubles simulating external vendor APIs:

- `mock-services/payvault.mjs` — Payment processor double (`createPayVaultMock`)
- `mock-services/taxbridge.mjs` — Tax filing provider double (`createTaxBridgeMock`)

Do **not** modify files inside `mock-services/`. Build your service integrations against their real request and response behavior.
