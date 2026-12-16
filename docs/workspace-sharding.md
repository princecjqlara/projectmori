# Workspace sharding

Mori keeps a workspace, its members, Pages, contacts, orders, messages, sync history and jobs together in one PostgreSQL database. Supabase Auth stays on the primary. The server validates the primary session, sets the authenticated role and JWT claims on the chosen connection, and checks membership under row-level security. Secondary projects store only the verified user UUID in a private identity table alongside the usual workspace membership. Never use secondary Auth credentials for the app.

The server uses the existing tenant row to find a workspace. Reordering connections does not change ownership. Listing workspaces merges the user's visible memberships. New workspaces go to the smallest eligible database, with tenant count as a tie-breaker. A workspace never spills into a different database. The separate [contact planner](contact-sharding.md) is a simulation.

## Deployment

1. Take backups and rehearse on staging. Use a dedicated empty Supabase project for each additional shard. Keep Auth, the browser Supabase URL and all browser keys on the primary. Disable the Data API and public signups on secondary projects. Use verified TLS and session-mode PostgreSQL URLs for the worker advisory locks.
2. Keep the existing primary in `DATABASE_URL`. On the migration host only, set `MORI_SHARD_URLS` to a JSON array of at most seven extra connections. Use a secret manager. Omit this variable for a single database.

   ```dotenv
   MORI_SHARD_URLS='[{"id":"east","url":"postgresql://USER:PASSWORD@HOST:5432/postgres"}]'
   ```

3. Run `npm run db:migrate` for the primary. Run `npm run db:migrate -- east` for the new database, using its configured name. The migration records the name permanently and uses it to select the identity foreign keys. Always use the named runner for a secondary. An already initialized primary cannot be relabeled as a secondary.
4. Run `npm run db:capacity`. Confirm every database reports the expected identity, healthy status and installed guard. Stop old workers and coordinate the connection list across all API, cron and worker instances before enabling traffic. Restart processes after changing configuration.
5. Test sign-in, workspace creation, permissions, Page ownership, webhook delivery and scheduled processing in staging. Each pool permits eight connections per server process per database. Budget for all replicas and keep the existing retention job running.

Every configured database must be reachable for cross-database discovery. Ambiguous ownership, mismatched IDs and failed discovery prevent routing. A missing configured database cannot be discovered. Never remove a populated shard, change its name or run with inconsistent lists. Restore connectivity or restore a verified backup before resuming. Do not retry uncertain external deliveries automatically. Page registration uses a primary advisory lock. Signed webhook batches are split by owning database and deduplicated on each destination. The worker processes its bounded batch independently on each shard.

## Storage limits

Run `npm run db:capacity` regularly. The command reports only shard names, workspace counts, decimal MB and guard status. Warning, unavailable, read-only or higher states return a nonzero exit code. During a single-primary rollout the report can show a pending migration. Application preflight checks are active once the code runs. The database triggers require the migration.

| Database size | Action |
| --- | --- |
| Below 350 MB | Normal operation |
| 350 MB | Investigate growth, review retention and prepare additional capacity |
| 400 MB | Stop placing new workspaces here |
| 450 MB | Pause inserts and updates on Mori tables. Keep reads and direct cleanup deletes available |
| 500 MB | Supabase Free plan database allowance per project |

The guard checks `pg_database_size(current_database())` before statements, including indexes, TOAST and other schemas. The 50 MB reserve reduces risk. Large or concurrent statements, Auth, system activity, migrations and other writers can still increase usage. A single large statement can exceed the reserve. Add the growth trigger to any future application tables. Some application deletes also write audit or sync records and may be blocked at the stop threshold. Deletes alone may leave allocated space unchanged. Check database size again after maintenance. Upgrade capacity or plan a verified workspace migration for a growing existing workspace. No live data copy, automatic failover or rebalancing is performed.

Monitor disk and WAL separately in Supabase. See [database and disk size](https://supabase.com/docs/guides/platform/database-size) and [plan allowances](https://supabase.com/docs/guides/platform/billing-on-supabase).

## Verification

Run `npm test` for boundary and configuration tests. For `npm run test:shards`, set `MORI_TEST_PG_PORT` to the port of a disposable loopback PostgreSQL cluster with pgcrypto and local postgres administration access. The test creates and removes two randomly named databases and any missing test roles. It supplies a local Auth fixture and substitutes a numeric array for pgvector. It exercises concurrent tenant routing, RLS, Page conflicts, split webhook retries, worker dispatch, new workspace placement, write refusal, reads and cleanup. It does not contact hosted projects.
