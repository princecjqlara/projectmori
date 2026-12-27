# Mori production and capacity audit

> This audit records the original baseline. See the [local fixes, new measurements and release blockers](reliability-rollout.md) before using these numbers for planning.

Reviewed commit `dfc9009` on 27 December 2026. **Hold expansion to more clients until the production schema, opt-outs, and connection use are verified.** Current storage is ample for the observed workload. The first constraints are application behavior, request size and worker throughput.

The review covered the public sign-in page, hosted Supabase configuration and aggregate statistics, SQL migrations, access rules, request handlers, workers, billing logic and local PostgreSQL simulations. No hosted data, permissions, schedules, deployments or provider accounts were changed. No test messages or paid model calls were sent.

## 1. Production checks

At 03:36 UTC the hosted PostgreSQL database referenced by the workspace reported the following.

| Check | Observation | Interpretation |
|---|---|---|
| Public deployment | Sign-in returned 200 with the new invitation text. Its compiled Auth host matches the configured database project. | The login shell is reachable. The server-side Vercel database URL and authenticated flows still require confirmation. |
| Migration ledger | 13 applied, 12 shared with this checkout. All shared checksums matched after line-ending normalization. | All four December 27 migrations are missing. The hosted-only `202612170002_facebook_publishing.sql` needs reconciliation before a migration rehearsal. |
| Required schema | No tenant routes, Page bots, employees or tenant archive column. Installed dispatch function lacks the new bot, archive and backlog checks. | If production uses this DB, directory queries, authenticated CRM access and webhook routing will fail. New webhook code returns 503 when it cannot resolve ownership. |
| Auth | Public settings reported `disable_signup=false` while local Supabase signup flags are disabled. | The invite-only UI alone does not enforce the Auth policy. Creating an Auth identity does not grant a tenant membership. |
| Data | One tenant, one Head membership, one contact, one stored message, one connected Page, 27 connected ad accounts. Tenant bot and ad automation flags were both off. | No meaningful evidence of capacity for sustained AI replies, ads or concurrent teams. Verify the 27 connections before activating automated sync. |
| Storage | 17,757,875 bytes, write stop at 450,000,000 bytes. | About 432 MB to the application stop. This measures the current database, not the entire Supabase bill. |
| Connections | 10 sessions in this database, one active including the observer, none idle in transaction. Server maximum 60. | A point sample. Internal services, reserved slots and pooler limits reduce usable connections. |
| Webhooks | 160 retained, all done, 128 created over seven days and 10 in the last day. Creation to final update p95 was 57.66 seconds. | Includes any test traffic. Completion of a stored envelope does not prove delivery of a reply. Failed HTTP ingress never stored here is invisible. |
| Scheduled work | 1,440 successful SQL dispatch checks over 24 hours. Four retained HTTP responses in that window, all 200. | Minute checks are cheap when idle. HTTP history may have been pruned. A successful SQL check does not prove a worker ran or drained the queue. |
| Project billing | Linked Vercel team denied CLI project and billing access. | No verified plan, invoice, CPU, transfer, function errors, spend cap, deployment SHA or production p95. Values below are scenarios. |

### Release recovery, in order

1. Check the production deployment SHA, database project, worker error counts and last accepted Facebook delivery. If the server uses the older schema, restore the last verified compatible build or take a controlled maintenance window. Avoid leaving a newer worker running against an older database.
2. Verify a restorable backup. Obtain the missing publishing migration from deployment history and compare its actual objects and triggers. Rehearse on a restored copy with the real Supabase extensions. Preserve the ledger. Local fixtures omit this extra migration.
3. Stop writes and schedulers for cutover. Follow [database deployment](workspace-sharding.md) for migrations on every configured database, directory verification and fresh scheduler installation. Enroll the confirmed Head and existing business using [agency setup](agency.md). Review each Page's copied knowledge, switches, assignments and plan.
4. Disable public registration at the hosted Auth provider and test an invited user, existing login, password recovery and the four role boundaries. Verify the worker accepts a signed dispatch ticket, confirm Page delivery and check for a backlog. Reconcile any missed messages with the inbox before resending anything.
5. Add a deployment gate comparing required migrations, schema objects, shard identity and scheduler revision. Keep a separate end-to-end health check for authenticated workspace access. A green build and public sign-in check cannot establish database readiness.

## 2. Backend findings

| Priority | Finding and evidence | Recommended correction and verification |
|---|---|---|
| Urgent | In `src/server/worker.ts` the freshness test gates `botReply`, which is where `src/server/bot.ts` records STOP. | Persist a recognized opt-out and cancel pending sends in the inbound transaction, independent of reply freshness. Test late and duplicate events, human control, disabled bots and already scheduled messages. Preserve the existing send-time consent check. |
| High | `withTenant` holds a connection throughout a handler. Studio reads and writes request more connections from the same eight-slot pool. Contact profile sync, AI calls and uploads can keep transactions open over slow network requests. | Use one short transaction per unit of DB work. Recheck authority and revision before writes. Release the connection before provider I/O. Bound pool waits and record checkout latency. Re-test with 8, 16 and 32 simultaneous requests. |
| High | One worker lock serializes webhooks, follow-ups, ad work and recovery per shard. Batch failure marks an entire envelope failed even if some messages succeeded. A 15-minute interruption threshold is evaluated by recovery, scheduled only daily on Vercel. A busy lock can skip recovery. | Separate ingestion, AI, delivery and maintenance jobs. Claim bounded batches with leases, preserve per-contact ordering and deduplicate event IDs. Track delivery attempts. Keep uncertain external sends for human review. Give recovery an independent schedule and alert on missed runs. |
| High | The due job checks time before a row, not inside its nested message loop or ad account pagination. Backlog replay starts before the internal deadline. A 300-second function can expire mid-work. | Propagate one deadline into every provider call, cap items and pages per task, and save resumable cursors. Test slow providers and interrupted batches with no duplicate sends. |
| High | Any due shard can wake a worker that probes all shards and tries each worker lock. If all eight supported databases dispatch simultaneously, up to 64 shard visits can occur per minute before job queries. | Route signed due tickets to the originating shard. Assign a single owner for primary backlog replay. Retain a separate explicit all-shard maintenance command. |
| High | The agency actions remove an employee's access to a business but expose no organization-wide employee suspension or individual client-login revocation. The employee directory independently authorizes creation. | Add employee suspension, client member removal and a reconciliation job that retires obsolete grants on all shards. Test old sessions after offboarding, including direct API access. |
| High | Client creation, archive, invitation, onboarding and membership discovery span separate commits. A failure can strand an archived tenant, leave an invitation without membership or show stale lead data. Repeated creation has no durable operation key. | Store an idempotency key and operation state on the primary. Reconcile incomplete steps using the same business ID. Test failure at each commit boundary. Compare membership sets as well as client and Page counts when checking routes. |
| High | `syncAds` fetches up to 91 calendar days every run. `graphPages` stops after 200 pages of up to 100 items. One full tenant can monopolize a worker. Spend updates skip unchanged rows but `optimizeAds` expects three days of rows updated within two hours. Successful reads of stable data can therefore fail the freshness gate. | Backfill in small date ranges. Refresh recent days incrementally. Record successful observation time by account and covered dates separately from data modification time. Require complete coverage before any budget action. Test unchanged spend and partial sync. |
| Medium | A legacy client without a subscription is treated as active. Token allowance is informational. Staff previews, vision, indexing and manual extraction can incur costs. Missing provider usage and failures before logging make totals incomplete. | Make grandfathering explicit. Set per-client and per-model spend alerts, configurable caps and concurrency limits. Reconcile provider statements. Keep unknown usage visible. Store immutable subscription periods and tie receipts to their original period. |
| Medium | Document indexing can run up to 512 sequential embedding calls by default inside the upload transaction. A staged upload solves request size but leaves indexing duration and memory unbounded by the worker budget. | Queue resumable chunk batches. Publish knowledge only after the full version is ready. Measure vector search on a production-like corpus before choosing a new index. |

Existing safeguards worth keeping include signed webhook validation, durable ingress before acknowledgment, tenant and Page ownership checks, role-filtered queries, optimistic edits, unique inbound IDs, and recording outbound intent before delivery. The snapshot route checks current access even when receiving a cache validator. Preserve this behavior during optimization.

## 3. Local capacity measurements

### Two reproduced failures

- **Out-of-order opt-out.** The fixture stored a newer inbound timestamp, then delivered an older STOP message. The handler saved one message but left the contact in intake with `opted_out=false`. The control contact receiving a current STOP had `opted_out=true` and state `stopped`. Both runs reproduced this. Treat the contact as opted out as soon as the event is accepted unless a separate, verified re-consent policy applies.
- **Studio pool exhaustion.** With the pool warmed, one request and four simultaneous reads all succeeded. At eight simultaneous reads, one of eight failed in 12.25 seconds on the first run. On fresh PostgreSQL, five of eight returned HTTP 500 in a 12.09-second batch. This matches the 12-second checkout timeout in `src/server/db.ts` and nested acquisition in `src/app/api/studio/route.ts`. Scheduling affects the failure count. Eight requests is a reproduction condition, not a production capacity ceiling. Verify checkout wait and queue length in staging.

The normal access suite passed on fresh PostgreSQL, including cross-tenant rejection, client portal restrictions, contact edits and revocation. The operational probes exercise additional cases. Type checking and lint on the harness passed.

### Snapshot size and latency

The repeatable harness uses disposable loopback PostgreSQL, the application request handlers and a Staff account restricted to one Page. Auth is simulated and the vector type is substituted. There is one existing visible contact plus the generated contacts. Every generated contact has three short inbound messages. No orders, large ad histories, attachments, paid AI calls or external latency are included.

| Generated contacts | Stored test messages | Returned messages | JSON bytes | Synthetic gzip bytes |
|---:|---:|---:|---:|---:|
| 1,000 | 3,000 | 2,000 | 1,710,829 | 130,920 |
| 5,000 | 15,000 | 2,000 | 5,106,829 | 263,150 |
| 10,000 | 30,000 | 2,000 | 9,351,831 | 428,026 |

**Local elapsed time.** Three warm requests per cell, median seconds. Messages were spaced one second apart. These timings include the local database, handler and body read. They exclude a real Auth round trip, the Vercel network and browser rendering. Machine load varied significantly. The timings illustrate the work involved and should not be used to predict production p95.

| Generated contacts | HTTP 200 | HTTP 304 with matching ETag |
|---:|---:|---:|
| 1,000 | 5.35 s | 5.25 s |
| 5,000 | 7.73 s | 7.30 s |
| 10,000 | 15.33 s | Interrupted |

The first temporary PostgreSQL installation lost runtime files during concurrent experiments. Connection resets from that installation are excluded. On a fresh installation the access and operations probes completed. The size and timing table uses successful responses from that fresh installation. Its server received a fast shutdown during the final 10,000-contact conditional measurement. The earlier run had delivered the same uncompressed JSON sizes at all three levels. The local load suite did not complete cleanly. Both temporary database processes are stopped.

These are serialized response sizes. Highly repetitive fake data compresses well. Real text, customer profiles, URLs and variable metadata can increase both sizes. The messages limit applies to the entire workspace. A busy Page can displace a different conversation from the snapshot. Add authenticated, cursor-based conversation history and verify older messages remain accessible.

**Where the work goes.** The visible workspace refreshes every 30–35 seconds and on visibility changes (`src/components/workspace.tsx`). `src/lib/sync-engine.ts` requests a live snapshot. `src/app/api/[...path]/route.ts` loads all visible contacts with share lists, orders, resources, members, ads, documents and FAQs, plus the spend window, messages, touchpoints and audit data. `src/server/snapshot-response.ts` builds a complete JSON buffer before hashing it and comparing the ETag. A 304 saves response bytes but still pays for Auth, SQL, transfer from the DB, object creation, serialization and hashing. The server streams the result in 64 KiB slices. [Vercel's 4.5 MB response limit exempts streamed responses](https://vercel.com/docs/functions/limitations). Confirm real production streaming, especially on other routes returning buffered JSON.

The local query plan at 5,000 generated contacts showed a sequential scan with a per-row access function and sort for contacts. The message query used a backward index scan and incremental sort with a per-row contact-access function. Large equal-timestamp groups made this slower. With three messages per contact, the two tables and their indexes grew by about 17.87 MB at 10,000 generated contacts in the spaced run. This excludes most other growth, vacuum overhead and retained history. Do not extrapolate a safe client count from it.

**Change the read path first.** Split summary metrics, 50-contact pages, and single-conversation history. Add a cheap freshness check keyed to the authenticated user, tenant, role, assignment revision and data revision. Invalidate on revocation, archive and transfer before returning a 304. Coalesce overlapping refreshes, back off when idle and remove unconditional full reloads after writes. Test order-matching indexes for messages on `(tenant_id, sent_at DESC, id DESC)` and contacts on `(tenant_id, first_inquiry_at DESC, id)` with actual role filtering and query plans. Evaluate a set-based Page authorization predicate. Keep RLS and re-run denial tests after every policy change.

## 4. Vercel and database budget

[Open the offline calculator](vercel-capacity-calculator.html) in a browser to change the assumptions. To refresh the model with authorized measurements, use [Vercel billing](https://vercel.com/docs/cli/billing) for project charges and [Vercel metrics](https://vercel.com/docs/cli/metrics) for the production routes supported by the team's plan. Make sure the selected team matches the linked project.

The repository selects Tokyo (`hnd1`). The [Vercel Functions price table](https://vercel.com/docs/functions/usage-and-pricing) lists Pro on-demand invocations at $0.60 per million, active CPU at $0.202/hour in Tokyo and provisioned memory at $0.0167/GB-hour. These rates apply to the modeled configuration only. Check the actual team contract, region and billing period before budgeting.

### Monthly dashboard polling scenarios

Assume a visible tab for eight hours on 22 days, a 32.5-second average interval, 10% changed responses, the compressed 5,000-contact fixture and no overlapping requests within a tab. That produces about 19,495 polls per tab. The cost illustration assumes **40 ms of billed active CPU and one billed GB-second per poll**, independent of measured local elapsed time. These inputs are hypothetical. Concurrent requests can share memory. Slow database waits can keep memory provisioned for much longer.

| Visible tabs | Polls/month | Changed response bodies | Active CPU hours | GB-hours | Example function charges |
|---:|---:|---:|---:|---:|---:|
| 10 | 194,954 | 5.13 GB | 2.17 | 54.15 | $1.46 |
| 50 | 974,769 | 25.65 GB | 10.83 | 270.77 | $7.29 |
| 100 | 1,949,538 | 51.30 GB | 21.66 | 541.54 | $14.59 |
| 500 | 9,747,692 | 256.52 GB | 108.31 | 2,707.69 | $72.95 |

Polls × (0.60 / 1,000,000 + CPU seconds × 0.202 / 3,600 + billed GB-seconds × 0.0167 / 3,600) gives the function column. At 100 tabs and ten times the memory duration, the same example rises to about $96 for polling alone. At 100% changed responses the example transfer column multiplies by ten. These are **partial scenarios**, excluding credits, plan fees, CDN and origin transfer charges, builds, logging, other APIs, database egress, Auth, storage, Cloudinary, AI and Meta services. The JSON bytes processed in memory are not a direct measure of network egress. Use the [Vercel billing and usage tools](https://vercel.com/docs/functions/usage-and-pricing) and Supabase usage for actual costs.

### Worker, connection and storage envelope

- With one minute checks and work continuously due, each configured dispatcher can issue about 43,200 worker requests in 30 days. Idle checks run in PostgreSQL. The daily recovery schedule in `vercel.json` adds about 30 calls. Inbound webhook requests, manual actions, retries and client views are additional.
- In `src/server/worker.ts`, one due run starts at most 50 webhook envelopes in its nominal first 90 seconds, then 50 follow-ups before 150 seconds, then three tenant syncs before 180 seconds. At five seconds per envelope, about 18 start within 90 seconds. A two-minute interval between successful lock acquisitions would mean about nine envelopes per minute, fewer if other work prolongs the lock. A burst of 100 could take over ten minutes. Each envelope can contain many events.
- `src/server/db.ts` allows eight connections per active process per database. Eight fully used pools targeting the primary could request 64 connections against a server maximum of 60, before allowing for internal services. Horizontal scaling can exhaust sessions while CPU and storage appear healthy. Measure real pooler and server headroom. Separate short request transactions from persistent workers. [Supabase connection modes](https://supabase.com/docs/guides/database/connecting-to-postgres) differ in session affinity. Keep session locks on a compatible connection, or replace them with leases before moving workers to transaction pooling.
- The new default policy warns at 350 MB, stops placement at 400 MB and blocks guarded growth at 450 MB. One large tenant stays on one shard. The primary remains responsible for routing, credentials in transit, backlog and subscription checks. Capacity failure can prevent even backlog acceptance or status updates. Track both primary and shard free space, growth per day, queue bytes, long transactions, dead rows and time to stop. PostgreSQL deletes alone may leave allocated file size unchanged.
- `move-client.ts` is an offline migration. It locks source tables, verifies the destination and marks the original tenant retired. The source copy still occupies storage. Add a verified, separately authorized retirement and space-recovery procedure before relying on moves for capacity relief. Rehearse a restore and compare both identity and row ownership after a move.
- Add a retention policy for AI usage details, post imports, bot versions, failed events, old messages and agency activity. Preserve required audit history and aggregate billing data. Batch deletions and monitor cleanup duration. [Vercel does not retry failed cron invocations automatically](https://vercel.com/docs/schedules/cron-jobs/manage-cron-jobs). Monitor the last completed recovery separately from HTTP success.
- When a client is archived, its Page can remain subscribed and the directory can still route its events. The worker skips archived tenants and can mark these envelopes done. Decide whether to unsubscribe, retain for controlled review or deliberately discard them. Expose the outcome to the operator. Test events received during a shard move separately from business suspension.
- The Page status trigger disables individual bots on transfer. The tenant-wide scheduling flag is recomputed on a Studio toggle. Check for stale tenant flags after transferring the last enabled Page, or the ad dispatcher may keep waking. Check ad sync eligibility independently of the messaging subscription.

## 5. Acceptance checks before growth

1. Verify migrations, the scheduler, signup controls and employee/client offboarding. Test delayed opt-outs, changed Page permissions and replay after a transfer. Require zero unauthorized reads, duplicate sends or lost opt-outs.
2. Measure at 1k, 10k and 50k contacts on staging, with 10, 50 and 100 visible tabs and realistic ad, order and message volumes. Include at least two large tenants on one shard and one on another. Exercise a sustained hour and a burst. Use mocks for paid providers and simulate rate limiting and timeouts.
3. Proposed initial goals are p95 below 1 second for a 50-contact page, below 300 ms for unchanged refreshes, below 1 second for durable webhook acknowledgment, below 100 ms for connection checkout, no pool timeouts and less than 0.1% 5xx. Choose a reply target separately. A minute dispatcher alone cannot promise a sub-minute p95 reply.
4. On Vercel, filter by project, production environment and deployment. Export daily requests, invocations, active CPU, provisioned memory, origin and CDN transfer, duration percentiles, timeout counts and status by route over 7 and 30 days. Compare against database reads and egress, session utilization, slow queries, queue age per shard and provider invoices. Record a cost per active client and per 1,000 completed conversations.
5. Alert if the oldest pending webhook exceeds two minutes, recovery misses a day, a shard stops accepting placements, estimated time to write stop falls below 30 days, or actual spend reaches 50%, 75% and 90% of a chosen budget. Document the responder and recovery procedure. These thresholds are proposed starting points.

### Reproduce locally

Use a dedicated disposable loopback PostgreSQL cluster with local database and role creation privileges. The harness creates random databases, replaces Auth calls, and rejects non-loopback capacity runs. It does not send Facebook or AI traffic. The updated operations command asserts consent state, queue behavior and Studio response codes. The capacity harness now measures the overview and a 50-contact directory page.

```powershell
$env:MORI_TEST_PG_PORT = "<local disposable PostgreSQL port>"
npm run test:access
npm run test:access -- --operations
npm run test:access -- --capacity
npm run test:access -- --capacity --burst
```
