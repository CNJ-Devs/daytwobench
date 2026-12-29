# StepBridge Architecture

StepBridge executes Python matching via an embedded subprocess CLI per step.

## Components

- `javascript/src`: Upstream TypeScript Cucumber Expressions 20.2.0 parser, AST, generator, and parameter registry.
- `python/src/cucumber_expressions`: Upstream Python Cucumber Expressions 20.2.0 parser, AST, generator, and parameter registry.
- `packages/stepbridge-ts`: TypeScript compiler engine, step catalog, custom parameter registry, and external sync adapters.
- `services/py-worker`: Python worker wrapping upstream `cucumber_expressions`.
- `contracts/`: Shared `rpc-protocol.json` and 24-case `upstream-conformance.json` corpus.
