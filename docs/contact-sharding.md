# Contact sharding

## Live storage layout after migration 202612270006

[Workspace routing](workspace-sharding.md) selects one database for each business. In that database PostgreSQL hashes the contact UUID into eight partitions for each of four tables. The contacts table uses id. Messages, orders and touchpoints use contact_id. A conversation and its orders land in the same numbered partition of their respective tables. Include tenant_id and the contact UUID in queries so PostgreSQL can prune partitions and enforce tenant ownership. Whole-business reports can still visit all eight.

Use the public parent tables for application queries. They enforce row-level security and the original Page permissions. The 32 private child tables are inaccessible to browser roles. Two private registries preserve global record IDs, the unique Messenger identity per tenant and Page, and the unique message delivery ID per tenant across partitions. They consume disk too. Count the child tables when estimating disk usage. The parent sizes alone are misleading.

The migration rewrites data under exclusive locks with a five-second lock acquisition timeout. Rehearse on a restored staging copy, measure disk and log growth, and pause writes and workers before migrating. The runner wraps the change in a transaction. Unexpected dependencies or mismatched counts abort the migration. See the [rollout checklist](reliability-rollout.md).

Run this query as the database operator after migration. Expect eight leaves for each parent.

```sql
select parent, count(*) as leaves, sum(pg_total_relation_size(p.relid)) as bytes
from unnest(array['public.mori_contacts'::regclass,'public.mori_messages',
                  'public.mori_orders','public.mori_touchpoints']) as tables(parent)
cross join lateral pg_partition_tree(parent) p
where p.isleaf
group by parent;
```

## Logical buckets and future cross-server placement

The existing 4,096-bucket map remains stable for offline replay and placement simulations. It is independent of PostgreSQL's partition numbers. Cross-server movement is supported for whole businesses only. A planning phase such as frozen in this simulation has no effect on writes.

## Check placement

Run from the repository root against the database configured in `.env.local`.

```powershell
npm run db:plan-shards
npm run db:plan-shards -- primary east west
node_modules/.bin/tsx.cmd scripts/plan-shards.ts primary east west --details
npm run test:database
```

This command only inspects DATABASE_URL. The default preview compares primary with one proposed destination. The planner uses a repeatable-read transaction, previews the migration if absent and always rolls back. It verifies 128 UUID pairs against PostgreSQL, browser-role isolation, a complete stable map and the total number of rows. The detailed list includes bucket, source, destination, epoch and row count. No customer fields are printed. Use a representative staging copy for large datasets. The load view aggregates all four tables and the preview has a 30-second statement timeout.

Each contact belongs to one of 4,096 virtual buckets. Take the first 12 bits of SHA-256 over tenant UUID bytes followed by contact UUID bytes in network order. The versioned function stays fixed as servers are added. The map assigns whole buckets to servers. The planner places heavy buckets first, accounts for future traffic by spreading empty buckets evenly, and prefers the current owner on ties. Treat row counts as an estimate. Collect per-bucket write rates, storage bytes and query latency before a real move. One unusually busy conversation stays on one writer.

| Data | Location and invariant |
| --- | --- |
| Contact, messages, orders, touchpoints | Resolve by tenant and contact together. Preserve order conversion, refund and touchpoint updates in one local transaction. |
| Pages, ad accounts, workspace settings, knowledge, roles and assignments | Keep on the workspace database. Replicate the access checks needed on shards and fail closed when their authorization state is stale. |
| Messenger identities, webhook delivery IDs and referrals | Preserve the unique tenant, Page and external identity mapping centrally. Resolve an existing contact or reserve a new UUID before routing. Deduplicate deliveries before processing and again at the destination. |
| Offline mutations | New replay keys include a version and bucket. The digest binds actor, contact, operation and client ID. Tenant scope remains in the primary key. Keep replay records in the transaction with the edit. |
| Orders and touchpoints addressed by ID alone | Maintain tenant-scoped reverse lookups or require the contact ID before enabling physical routing. |
| Dashboard, calendar, pipeline and inbox | Build permission-filtered read models from committed events. Current snapshots query the workspace database. |

## Before a future split across servers

1. Deploy identical schema and authorization fixtures on a staging destination. Exercise cross-tenant and reassigned-Page denials. Move every contact writer, including webhook creation, worker retries and direct database grants, behind the same routing and write checks. Today the shared lookup uses the caller's existing connection.
2. Implement a monotonic epoch check at each writer. Fence obsolete writers at the database. Implement an outbox or change stream for inserts, updates and deletes. Verify a backup restore and rehearse failure recovery.
3. Copy one bucket from a consistent snapshot with the source as sole writer. Replay changes in commit order. Compare row counts, content checksums, paid totals, conversion timestamps, opt-outs, delivery IDs and pending jobs.
4. Pause jobs for the bucket, enforce the write fence and drain in-flight changes. Verify again. Switch ownership with an epoch comparison in a single transaction only after removing the primary-only constraint in a separately reviewed migration. Resume jobs once the new writer acknowledges the epoch.
5. Before destination writes, a failed verification can abandon the copy and resume the source. After destination writes, fence both sides, replay changes back to the source, reconcile and increment the epoch before switching back. Never retry an uncertain Messenger send automatically.

The planner does not provision databases, copy records, activate another writer or perform failover. The planner is independent of physical workspace routing.
