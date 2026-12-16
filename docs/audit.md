# Mori audit, 16 December 2026

**Historical findings.** The 17 December changes require authorization for scheduled jobs, configure the Page callback on moriworkspace.vercel.app, and add a Supabase dispatcher. See the [current deployment instructions](../README.md#production-scheduling-and-upload-storage).

The local checkout passed the automated checks listed below. The table records the scheduling decision and two outstanding integration issues.

| Priority | Finding | Required action |
| --- | --- | --- |
| Public scheduling | Cron and worker routes intentionally accept requests without credentials. Unknown and duplicate job names return HTTP 400. The shared lock prevents simultaneous runs. | Anyone with the URL can trigger repeated jobs, including message delivery and enabled ad automation. Monitor invocation volume and provider usage. |
| Before Messenger traffic | Meta accepted the credentials and app domain. The active Page subscription has the requested fields but a different callback. No Page was connected in the checked database. | Confirm ownership of the existing callback before changing it. Mori expects `https://moriworkspace.vercel.app/api/webhooks/facebook`. Connect the intended Page and rerun `npm run doctor:facebook`. |
| Before live AI use | OpenRouter accepted the key and listed `typesafe/jev-1.14`. The account had no available credits. Real inference returned HTTP 402 despite remaining key allowance. | Fund the account to verify successful extraction with `npm run test:autofill:live` and `npm run test:integration`. See [credit limits](https://openrouter.ai/docs/api/reference/limits) and the [Decisions API](https://openrouter.ai/docs/guides/features/decisions). |

## Findings corrected locally

- The change feed previously returned raw PostgreSQL resource payloads, including encrypted token fields. Workspace members now refresh through a snapshot with row-level access checks. Administrators receive only public resource fields. The cursor advances through the delivered page and requests a reset if the prior position expired.
- Offline edits now lock the visible contact before replay, bind the key to the actor and contact, and commit the response with the edit. Older unscoped entries require review. The browser sends every queued edit in order.
- The ad log could leave contacts and orders stale. Online refresh now uses the authoritative snapshot. Offline fallback uses the user and workspace cache on network failure. The cache no longer skips same-length edits based on a partial string comparison.
- The worker conditions claims on queue state, skips paused tenants when selecting due follow-ups and discards failed lock connections. The tenancy test processes only its own signed synthetic event.
- The server uses OpenRouter Decisions v1, including for the old alpha configuration. A credit refusal on manual autofill returns 503 and preserves existing fields. Knowledge search can fall back to one exact approved FAQ. Uncertain matches return no answer. An AI error in automated conversation routing goes to human care.
- Added Next.js ESLint checks, corrected React state handling, and updated Vitest after two audit advisories. Authenticated route handlers reject extra path segments and missing deletion targets.

## Verification

| Check | Observed result |
| --- | --- |
| Unit tests | 90 passed across 12 files, including simulated provider errors, autofill, bot, OAuth, webhook, scheduling, sync and placement |
| Browser | Four Chrome tests passed, including desktop and mobile layouts, sign-in, password setup, tenant switching, order persistence, logout and 29 anonymous method/path checks |
| API feature sweep | 19 of 19 passed, including pipeline validation, refunds, messaging eligibility, FAQ, scheduling, settings and sync |
| Sync and tenancy | Real sign-ins, cross-tenant and Page isolation, role checks, token filtering, rejected replay, stale writes, concurrent retries, signed webhook persistence and deduplication passed locally |
| Service integration | Real Supabase authentication, Cloudinary upload and cleanup, indexing, retrieval, referral attribution, seven touchpoints, opt-out and credit refusal passed |
| Database | Verified TLS, eight migration checksums, 18 RLS-enabled tables, zero invalid Mori indexes and zero unvalidated Mori constraints. Isolation, restricted writes, paid conversion and refund reversal passed inside a rollback. |
| Sharding | 128 TypeScript/PostgreSQL hash comparisons passed. Verified child counts with synthetic rows and balanced empty buckets. No placement schema remained after rollback. See [rollout plan](contact-sharding.md). |
| Tooling | Lint, type checking, optimized production build and Git whitespace check passed. The final npm audit reported zero known vulnerabilities. |
| Browser assets | Checked 14 compiled static assets for exact matches to ten configured private values. No matches were found. |

## Scope and follow-up

The tests used a local server with the configured Supabase and Cloudinary services. They created temporary QA data and removed it. The public webhook accepted a valid challenge and rejected invalid credentials and unsigned events. No production deployment, scheduler change, Page subscription change, ad mutation, real customer message or physical database move was performed.

Successful model responses were covered by fixtures. Live vector retrieval had no embedding key. Live Facebook login, Page authorization, deliveries, ad synchronization and ad optimization still need authorized test assets. The signed local webhook exercises ingestion independently of those services.

The online snapshot still loads all contacts and orders. Measure latency and memory at representative volume, add contact-level pagination and implement permission-aware reporting before physical cutover. Current database contents were too sparse to estimate production shard load. Browser caches can retain data on disk and the private database change log still stores historical encrypted resource payloads until retention runs. Review cache expiration and data minimization before wider rollout.
