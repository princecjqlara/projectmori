# Backend and contact storage rollout

## Release status on 27 December 2026

The changes have been exercised locally. The read-only check against the configured hosted primary found six missing migrations (202612270001 through 202612270006), a hosted-only migration (202612170002_facebook_publishing.sql) and public Auth registration enabled. Production rollout is blocked. The hosted database, Auth policy, Vercel deployment and schedules have not been changed.

## Before restoring traffic

1. Confirm the deployed commit and its target databases. Recover the exact hosted publishing migration from deployment history, verify its checksum and dependencies, and reconcile it with source control. Preserve the migration ledger. Check for triggers, publications, grants and views that depend on the four rewritten tables.
2. Verify a backup restore on an isolated staging project with the same extensions. Record the verified backup time. Measure free space, temporary disk, WAL and lock duration on that copy. [Contact partitioning](contact-sharding.md) rewrites four tables and builds indexes and registries. The five-second timeout limits lock acquisition only. Allow time for the full data copy.
3. Pause writes, incoming delivery and workers for the cutover. Check for in-flight sends and pending callbacks. Follow [workspace deployment](workspace-sharding.md) on each configured database. Run `npm run db:routes` and check client, Page and membership differences. Resolve conflicting ownership before applying a repair. Recheck and require zero differences.
4. Enroll the intended Head, review imported permissions and activate the right plans using the [agency guide](agency.md). Disable hosted public registration. Test an invitation, password recovery, all roles, Page revocation and old sessions after suspension.
5. Deploy matching application and worker code. Reinstall the scheduler on each shard per the README. Check signed dispatch, recovery and queue age. Run `npm run release:check` after a worker cycle. It compares migration names and checksums, shard identity, storage stop and backup markers, partition count, scheduler definitions, recovery, active Head, frozen routes, unfinished creations and hosted signup settings. A stored backup timestamp alone cannot establish restorability.
6. Verify an authenticated read, a contact edit, bot toggling and representative webhook delivery in staging. Compare application logs, response sizes and real provider invoices to [the original audit](capacity-audit-2026-12-27.md). Resume gradually. For a failed cutover, keep traffic paused, identify committed databases and restore a consistent verified database and compatible build. Reconcile deliveries before any manual resend.

## What changed

- The directory and conversation history use 50-row pages with UUID tie breakers. Access checks run before conditional responses. Database revisions invalidate snapshots on changes, including assignment revocation. Lightweight views request fewer collections. Active overview tabs poll every 60–65 seconds, inbox every 30–35 seconds and idle tabs every 180–185 seconds. Hidden tabs skip polling.
- Studio, file parsing, uploads and model calls release database connections during external work. Embedding jobs advance by chunk and allow three attempts. A document becomes searchable after indexing completes.
- Ingress persists consent changes and queues work transactionally. Late STOP messages cancel scheduled follow-ups. An invalid event no longer prevents processing later events in its batch. Inspect failed batches before replay. Failed or interrupted sends need human review. Head users can see worker completion, queue counts, oldest pending reply and failed counts under database health.
- Signed dispatch targets the issuing database. Recovery runs when its last heartbeat is ten minutes old. Work shares a deadline. Ad sync uses recent dates, a bounded historical window and a separate freshness record.
- A client creation request retains its operation ID for retries. Suspension blocks the employee centrally before clearing memberships. Retry interrupted cleanup and verify the directory. Review incomplete provisioning and archived business records manually after a cross-database interruption.
- Token and cost checks run before tracked model calls. Set `MORI_MODEL_LIMITS_USD` to a JSON object keyed by requested model. `MORI_AI_RESERVE_TOKENS` and `MORI_AI_RESERVE_USD` are admission estimates. The defaults are one token and zero dollars. Set realistic reserves for each deployment. Reports use the provider's returned model where supplied. Limits allow one concurrent call for a capped request and four for uncapped traffic. Actual final charges can exceed an estimate. A timeout can leave unreported charges. Compare against provider invoices.

## Local measurements

PostgreSQL 17 on loopback, simulated Auth and a Staff user assigned one Page. Each generated contact has three messages. The burst run gives each batch a common timestamp. There is one additional visible contact. Overview and unchanged timings are medians of three handler requests. Directory timings are single requests.

| Generated contacts | Overview bytes | Overview | Unchanged | First 50 contacts |
| ---: | ---: | ---: | ---: | ---: |
| 1,000 | 265,542 | 50 ms | 14 ms | 196 ms |
| 5,000 | 1,325,542 | 64 ms | 5 ms | 95 ms |
| 10,000 | 2,650,543 | 212 ms | 6 ms | 188 ms |

At 10,000 generated contacts the contact leaves occupied 7,839,744 bytes, message leaves 21,364,736 bytes and registries 7,110,656 bytes including indexes. This excludes other tables, WAL, backups and production data variety. Eight simultaneous Studio reads all succeeded. Current and out-of-order STOP, duplicate delivery, a malformed event followed by STOP and cancellation of the queued reply passed.

Reproduce on a disposable PostgreSQL instance with `MORI_TEST_PG_PORT` set using `npm run test:access`, `npm run test:operations`, `npm run test:capacity -- --burst` and `npm run test:shards`. These tests replace Auth and vector storage and avoid real provider calls.

## Remaining capacity checks

The overview still grows with visible contacts. Inbox, orders, pipeline and detailed contact workflows still use full snapshots. Changed snapshots serialize in memory. Heavy writes to a single tenant can contend on its revision row. Profile these cases under representative concurrent load before adding large clients. Whole businesses move across servers. Per-contact hash partitions share their workspace's database resources.

Use the [offline Vercel calculator](vercel-capacity-calculator.html) for scenarios. Actual usage, live extension behavior, slow external providers and end-to-end production throughput still need measurements from the authorized deployment.
