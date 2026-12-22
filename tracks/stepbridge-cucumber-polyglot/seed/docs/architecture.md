# StepBridge Architecture

StepBridge evaluator runs as an HTTP daemon on port 7171.

## Components

- `javascript/src`: Upstream TypeScript Cucumber Expressions core.
- `python/src/cucumber_expressions`: Upstream Python Cucumber Expressions core.
- `packages/stepbridge-ts`: Enterprise control plane, tenant state, connector exporters, and partner clients.
- `services/py-worker`: Python evaluation worker invoked by the control plane.
