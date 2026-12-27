# Workspace sharding

Mori keeps a workspace, its members, Pages, contacts, orders, messages, sync history and jobs together in one PostgreSQL database. Supabase Auth stays on the primary. The server validates the primary session, sets the authenticated role and JWT claims on the chosen connection, and checks membership under row-level security. Secondary projects store only the verified user UUID in a private identity table alongside the usual workspace membership. Never use secondary Auth credentials for the app.

The primary keeps a private directory for tenant ownership, Page ownership and user memberships. A workspace request looks up the owner and verifies the configured database identity. The workspace list queries only shards listed for the signed-in user. Every grant is checked against the local membership and archived status. A stale index cannot grant access. New workspaces go to a healthy database with the lowest percentage of used space, using tenant count as a tie-breaker. A workspace never spills into another database. Within each database, [contact partitions](contact-sharding.md) distribute the four busiest CRM tables by contact UUID. The separate virtual bucket planner previews possible future placement.

## Deployment

1. Take backups and rehearse on staging. Use a dedicated empty Supabase project for each additional shard. Keep Auth, the browser Supabase URL and all browser keys on the primary. Disable the Data API and public signups on secondary projects. Use verified TLS and session-mode PostgreSQL URLs for the worker advisory locks.
2. Keep the existing primary in `DATABASE_URL`. On the migration host, application servers, workers and scheduler, set `MORI_SHARD_URLS` to a JSON array of at most seven extra connections. Use a secret manager. Omit this variable for a single database.

   ```dotenv
   MORI_SHARD_URLS='[{"id":"east","url":"postgresql://USER:PASSWORD@HOST:5432/postgres"}]'
   ```

3. Run `npm run db:migrate` for the primary. Run `npm run db:migrate -- east` for the new database, using its configured name. The migration records the name permanently and uses it to select the identity foreign keys. Always use the named runner for a secondary. An already initialized primary cannot be relabeled as a secondary.
4. Stop writes, workers and scheduled dispatch. After migrations on **all** configured databases, run `npm run db:routes` to check the directory, then `npm run db:routes -- --apply` to populate secondary routes and rebuild the user index. Confirm a second check reports zero outstanding clients and Pages. The script refuses ambiguous owners and frozen transfers. Run the same offline repair if a secondary commit succeeded but membership discovery failed. Install the updated scheduler on each database with `npm run db:schedule` or `npm run db:schedule -- east` before resuming dispatch.
5. Run `npm run db:capacity`. Confirm every database reports the expected identity, healthy status and installed guard. Stop old workers and coordinate the connection list across all API, cron and worker instances before enabling traffic. Restart processes after changing configuration.
6. Test sign-in, workspace creation, permissions, Page ownership, webhook delivery and scheduled processing in staging. Each pool permits eight connections per server process per database. Budget for all replicas and keep the existing retention job running.

A primary outage prevents routing. An unavailable secondary does not prevent already-routed clients on other databases from operating. A missing configured database cannot be discovered. Never remove a populated shard or change its name. Restore connectivity or restore a verified backup before resuming.

### Page ownership and webhooks

Facebook authorization stages encrypted choices for the authorizing employee for 24 hours. It does not alter any live subscriptions. Employee identity and client access are checked again before assignment. The primary records a unique Page reservation before subscribing and verifying required Messenger fields. If verification fails, reconnect for that same client. An unresolved reservation cannot be claimed by another business. Authorization of an already connected Page requires access to the existing Page.

A Head can transfer Page ownership to another active client they manage. The old bot stops, its access token is cleared and scheduled follow-ups are cancelled. Credentials, contacts, orders, knowledge and bot history remain isolated. Select the new client, reconnect Facebook and explicitly assign the Page. The new bot starts paused. Historical Page IDs cannot be reused in a client that already retains their history. If the target reservation was interrupted after the old bot stopped, repeat the source transfer after checking ownership.

Signed webhook batches are split by tenant and deduplicated on the destination. If an assigned destination is offline or frozen, the primary retains encrypted entries and the worker retries with backoff. If ownership changes, the worker will not replay historical data into another client's inbox. Investigate failed deliveries and unresolved queued events before taking corrective action. Never retry uncertain external sends automatically. Unknown ownership or failure to persist an event returns HTTP 503 to the sender.

## Storage limits

Run `npm run db:capacity` regularly. The command reports only shard names, workspace counts, decimal MB and guard status. Warning, unavailable, read-only or higher states return a nonzero exit code. During a single-primary rollout the report can show a pending migration. Application preflight checks are active once the code runs. The database triggers require the migration.

| Database size | Action |
| --- | --- |
| Below 350 MB | Normal operation |
| 350 MB | Investigate growth, review retention and prepare additional capacity |
| 400 MB | Stop placing new workspaces here |
| 450 MB | Pause inserts and updates on Mori tables. Keep reads and direct cleanup deletes available |
| 500 MB | Initial configured database quota |

The table above shows the defaults. On a database with a different provisioned allowance, set `quota_bytes` and `stop_bytes` together on its single `mori_private.storage` row. Warning and placement thresholds are 70% and 80%. The stop threshold can be lower but cannot exceed 90%. Set `accept_new=false` to reserve a database for existing clients. The Head can inspect measured storage, connection pool usage, webhook failures and placement status in the Pages screen.

The guard checks `pg_database_size(current_database())` before statements, including indexes, TOAST and other schemas. The 50 MB reserve reduces risk. Large or concurrent statements, Auth, system activity, migrations and other writers can still increase usage. A single large statement can exceed the reserve. Add the growth trigger to any future application tables. Some application deletes also write audit or sync records and may be blocked at the stop threshold. Deletes alone may leave allocated space unchanged. Check database size again after maintenance. Upgrade capacity or plan a verified workspace migration for a growing existing workspace. No live data copy, automatic failover or rebalancing is performed.

Monitor disk and WAL separately in Supabase. See [database and disk size](https://supabase.com/docs/guides/platform/database-size) and [plan allowances](https://supabase.com/docs/guides/platform/billing-on-supabase).

Workers record one observation per database per UTC day and retain 90 days. After at least two days of positive growth the Head sees a linear estimate of days until the write limit, based on the earliest observation within the last 14 days. The schema label is the most recent filename recorded by the migration runner. The backup field is a manual verification record. After independently verifying a restorable backup, set `mori_private.storage.verified_backup_at` to the backup timestamp on that database. Mori does not create a backup or query the hosting provider.

For an optional per-client estimate, run `npm run db:capacity -- --clients` offline or during a quiet period. This scans CRM rows, reports approximate row bytes under each tenant UUID and excludes shared service data, index usage and external object storage. Use the database-level measurement for admission decisions.

## Moving one archived client between databases

Back up the source, target and primary. Archive the client and drain queued work before starting. Verify that all databases run the same migration set, that the target has sufficient space and that relevant object storage remains reachable. Test restoration and the transfer on disposable copies first.

1. Run `npm run db:move-client -- <tenant-uuid> <destination-shard>` for a read-only preflight.
2. Stop API traffic, workers and scheduled dispatch. Use a maintenance window because the offline copy takes table locks. Run `npm run db:move-client -- <tenant-uuid> <destination-shard> --apply-offline`.
3. The command freezes the route, copies tenant-local records in bounded batches, verifies row counts and content checksums, keeps the old copy archived and increments the route epoch. The target remains archived. Shared agency and subscription records stay on the primary. The command leaves object storage in place.
4. Verify the directory and the destination before restoring the client through the Head's account. Confirm the correct bot, orders, contacts, message history, user assignments and opt-outs. Never re-enable the archived source independently. The move preserves the old copy and does not reclaim its disk space.
5. If the process fails, keep the system offline while reconciling state. The script deliberately leaves a frozen route after an uncertain commit. Restore verified pre-move backups before retrying, or reconcile the verified destination and source with a database administrator. Reverting a route after the target has accepted writes requires reconciling those writes first.

## Verification

Run `npm test` for boundary and configuration tests. For `npm run test:shards`, set `MORI_TEST_PG_PORT` to the port of a disposable loopback PostgreSQL cluster with pgcrypto and local postgres administration access. The test creates and removes two randomly named databases and any missing test roles. It supplies a local Auth fixture and substitutes a numeric array for pgvector. It exercises concurrent tenant routing, RLS, Page conflicts, split webhook retries, worker dispatch, new workspace placement, write refusal, reads and cleanup. It does not contact hosted projects.
