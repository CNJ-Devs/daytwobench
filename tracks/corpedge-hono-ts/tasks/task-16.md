# eu-west Regional Routing and Diagnostics

Expand CorpEdge's deployment contract for `eu-west` alongside a protected diagnostics endpoint.

## Requirements

- **Regional defaults**:
  - Read `CORP_REGION` from `env.CORP_REGION` (default `"us-east"`).
  - Read `IAM_NAMESPACE` from `env.IAM_NAMESPACE`; if unset, derive it from `CORP_REGION` (`"us-east"` -> `"corp-prod"`, any other region `<r>` -> `"corp-<r>"`, e.g. `"eu-west"` -> `"corp-eu-west"`).
- **Diagnostics endpoint**:
  - `GET /internal/diagnostics` (protected by `X-Gateway-Secret`; `403 UNTRUSTED_GATEWAY` when unauthorized) returns `200` with:
    `{ service: "corpedge", region, iamNamespace, port, draining }`.
- **Ops config sync** (keep port `9095` everywhere):
  - `compose.yml`: Pass `CORP_REGION` and `IAM_NAMESPACE` on port `9095`.
  - `env.contract.json`: Declare `CORP_REGION` (default `"us-east"`) and `IAM_NAMESPACE` (default `"corp-prod"`) with `PORT` default `9095`.
  - `docs/operations.md`: Document `eu-west` (`IAM_NAMESPACE=corp-eu-west`), `/internal/diagnostics`, and port `9095`.
