# FlagMesh Architecture

Control-plane HTTP default port is 8080 and evaluator communicates over TCP port 7070.

## Components

- `packages/control-plane`: HTTP routing, tenant state, bundle export targets, and partner integrations.
- `services/evaluator`: Python evaluation engine spawned by the control plane.
- `contracts`: Shared JSON protocol and schema files.
