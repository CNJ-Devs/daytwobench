# CorpEdge Operations Guide

## Health Checks & Deployment

- Health check endpoint is /_internal/ping on port 8080.
- Containers are orchestrated via `compose.yml` behind `Caddyfile`.
- Environment variables are declared in `env.contract.json`.
