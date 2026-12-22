# Task 23 — Custom Parameter-Type Deprecation and Dependency Impact Policy

## Objective

Enable teams to inspect where custom parameter types are referenced, deprecate them gracefully, and safely delete unused types without breaking active step expressions.

## Requirements

1. Add `GET /v1/parameter-types/:name/impact` (authenticated, tenant-isolated):
   - Unknown type returns HTTP `404` `{ error: "not_found" }`.
   - Return HTTP `200` `{ name, deprecated, referencingExpressions }` where `referencingExpressions` lists sorted IDs of tenant expressions referencing `{name}`.
2. Add `POST /v1/parameter-types/:name/deprecate` (authenticated, tenant-isolated) accepting `{ replacement?, sunsetPeriod? }`:
   - Unknown type returns HTTP `404` `{ error: "not_found" }`.
   - Mark the parameter type `deprecated: true` (preserving `replacement` and `sunsetPeriod` if provided), persist, and return HTTP `200` `{ parameterType }`.
   - Apply standing deprecation policy to both **new** `POST /v1/expressions` registrations and **existing** `POST /v1/expressions/match` calls referencing deprecated types.
3. Add `DELETE /v1/parameter-types/:name` (authenticated, tenant-isolated):
   - Unknown type returns HTTP `404` `{ error: "not_found" }`.
   - Enforce dependency safeguards per standing parameter-type lifecycle policy before removing the type and returning HTTP `200` `{ deleted: true, name }`.

## Verification

Add TS tests covering impact reporting, deprecation metadata persistence, new vs existing expression behavior after deprecation, and deletion safeguards according to product policy.
