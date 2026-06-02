# TODO

Cleanup needed before this repo can be flipped public / used as a generic
BYO sync server by someone other than timeflies.today.

## Open-source hygiene

- [ ] README — what it is, how to run (`docker compose up`), env vars, wire protocol summary.
- [ ] LICENSE — AGPL-3.0 is the obvious pick (protects against hosted-fork without contributions).
- [ ] `.env.example` listing every recognised var with safe defaults / comments.
- [ ] Standalone `docker-compose.yml` that boots just the sync server (current compose lives in the parent monorepo and wires it next to Strapi).
- [ ] Minimal CI: `npm install && npm run typecheck && docker build`.

## Decouple from the timeflies.today app

The server currently bakes in app-specific assumptions. A generic
deployer can't use it as-is.

- [ ] `src/schema.sql` hard-codes the app's tables (tasks, checklists, …). Should be supplied by the deployer — read from `SYNC_SCHEMA_PATH` (env), mounted as a volume in the example compose.
- [ ] `src/sync.ts` rate-limits via `SELECT count(*) FROM tasks` (lines ~198–200). Switch to a table-agnostic metric (e.g. count rows from the user's site in `crsql_changes` within the window), or make the table+column configurable via env.

## Auth portability

- [ ] Document the current auth contract: HS256 JWT signed with `JWT_SECRET`, user id in `id` or `sub` claim.
- [ ] Accept `sub` as a fallback to `id` so generic JWT signers work without renaming.
- [ ] (Future) Optional JWKS/OIDC verifier for deployments that don't share a secret with their auth server.
