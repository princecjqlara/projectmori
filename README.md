# Mori

A local, full-stack customer workspace for Facebook Messenger sales: guided intake, Jev decisions, approved knowledge, human handoff, seven-day touchpoints, contact profiles, orders, and first-inquiry cohort reporting.

Built with Next.js, React, TypeScript, PostgreSQL/Supabase Auth, and Cloudinary. The supplied credentials are in **`.env.local`**, which Git ignores. Real credentials are never included in `.env.example` or browser bundles.

## Run locally

Requires Node.js 22+.

```powershell
npm install
npm run doctor
npm run dev
```

Open **http://127.0.0.1:3000**. Signed-out visitors go to `/sign-in`. Access is by invitation. Only employees enrolled by an organization can provision client accounts. Before upgrading, follow the [agency setup guide](docs/agency.md) and [database routing instructions](docs/workspace-sharding.md). The old public workspace creation endpoint has been retired.

Read the [release checklist](docs/reliability-rollout.md) before deploying the new worker and [contact partitions](docs/contact-sharding.md). Run `npm run release:check` to inspect the configured databases and signup policy without writing changes.

For an existing deployment, back up each database, pause traffic and background jobs, and rehearse on staging. Apply all migrations on the primary and each named secondary. For multi-database setups run the directory backfill before restarting. Review existing memberships and explicitly assign Pages to Team Leaders and Staff. Keep public signup disabled in the hosted Auth configuration as well as in local Supabase. Confirm the intended Head with the operator before linking legacy workspaces.

The public app is **https://moriworkspace.vercel.app**. Enable **Facebook** in Supabase Authentication → Sign In / Providers using the Meta app credentials. In Meta, add `https://qbfizfgytzcuwydjbate.supabase.co/auth/v1/callback` as a Valid OAuth Redirect URI. This login callback is separate from `https://moriworkspace.vercel.app/api/facebook/callback`, which connects business Pages and ad accounts after signing in. Set Supabase Auth Site URL to `https://moriworkspace.vercel.app` and allow `https://moriworkspace.vercel.app/auth/callback` and `https://moriworkspace.vercel.app/auth/callback?next=/set-password`. The PKCE email link must be opened in the same browser that requested it. Team invitations also accept Supabase’s implicit invitation session. Roles always come from workspace memberships in PostgreSQL, never from login profile metadata.

Run the background worker in a second terminal:

```powershell
npm run worker
```

Use an always-running Node worker or HTTP scheduling. The worker uses session-level locks and requires a session-mode database connection. The local worker polls every 30 seconds.

### Production scheduling and upload storage

Set a random server-only `CRON_SECRET` of at least 16 characters in production and the installer environment. Deploy the protected routes first. Vercel runs daily recovery via `/api/cron?job=recover`. The cron route accepts GET and POST, and `/api/worker` accepts POST. Both require an Authorization bearer token for manual runs. Accepted jobs are `webhooks` (default), `touchpoints`, `sync`, `due` and `recover`. Keep the separate Messenger verify token in `FACEBOOK_WEBHOOK_VERIFY_TOKEN`.

For the hosted Supabase deployment at `https://moriworkspace.vercel.app`, run `npm run db:schedule` on the migrated primary. Repeat with `npm run db:schedule -- <shard-id>` for each additional Supabase shard and after rotating the secret. The installer requires pg_cron, pg_net, Vault and pgcrypto. It stores a per-shard signing key in Vault. Every minute the database checks for pending events, eligible touchpoints and connected ad accounts due for hourly sync. The check also wakes for pending replies, knowledge indexing and recovery every ten minutes. Due work triggers a POST with a signed, single-use ticket valid for 90 seconds. Each ticket selects its own shard. Per-job locks and row claims protect concurrent work. Check `cron.job_run_details` and HTTP status codes in `net._http_response` separately. To stop dispatch on a shard, run `select cron.unschedule('mori-dispatch-due')` there.

Create a private Supabase Storage bucket named `mori-private-uploads` with a 20 MiB per-file limit on the primary project. No public policies are required. Files over 4 MiB use a signed, workspace- and user-scoped upload. The server removes staged objects after retrieval. Daily HTTP recovery removes up to 100 abandoned uploads older than 24 hours. Use `npm run test:transfers` for localhost or append `-- --production` for the live domain. This creates and cleans up a temporary account and workspace.

## Connection status

- PostgreSQL: migrations applied over verified TLS, using the public Supabase root certificate in `config/supabase-ca.crt`.
- Supabase Auth: publishable and server secret keys verified.
- Cloudinary: configured; signed uploads run through the server.
- Facebook: app credentials configured. A Page/account OAuth connection and Meta setup are still required before live messages or ad spend can be accessed.
- Jev: configured through **OpenRouter**, using `typesafe/jev-1.14` at the Decisions API. The server-only `OPENROUTER_API_KEY` is stored in ignored `.env.local`. Direct TypeSafe access remains supported by setting `JEV_PROVIDER=typesafe` with the matching URL/model and `JEV_API_KEY`.
- Optional vector embeddings: set `EMBEDDING_API_KEY` to enable 1536-dimensional hybrid retrieval. Indexed full-text retrieval works without an embedding key.

`supabase init` has been run. `supabase link` was attempted, but the CLI account currently logged in on this computer lacks project permissions. This does **not** block the application or the direct migration runner. To use management commands, sign in to an account with access to the project, then run:

```powershell
npx supabase login
npm run supabase:link
```

A Supabase **personal access token** (`sbp_...`) is different from a project API secret (`sb_secret_...`). Do not substitute the API secret for the CLI token.

## What is implemented

**Jev autofill.** The worker extracts missing contact details and configured intake answers from natural customer messages, including multiple fields in the first message. It also captures a supplied phone/email when the form does not explicitly request them. Jev chooses literal text boundaries and independently verifies each proposed value; code validates email, phone, number, and choice formats. Existing profile values and answers are preserved. Source-message text, timestamp, provider/model, and support score are retained in the profile's Intake answers tab. Required details still missing are asked next; the system never fabricates missing answers or marks orders paid from a message. Automatic autofill uses the published Page bot’s autofill setting while the bot is active. **Autofill details** in a contact profile processes existing conversation history on demand. Stop/opt-out messages never trigger automatic extraction. The support score is a model judgment, not an empirically validated accuracy percentage. Processing considers up to 240 tokens from the most recent customer messages; older/missing evidence stays unfilled.

**Clients and Page access.** The organization Head, Team Leaders and Staff can provision a business and invite its representative. Only the Head and authorized Team Leaders may archive a client. A Head can restore one. Each client stays on one database. Team Leaders and Staff use explicit Page and ad account assignments. A client login has onboarding, subscription and bot controls for its own business. Client logins cannot create businesses, connect Facebook, publish bots, or view the internal CRM. Employee snapshots require online access verification, including after reconnecting.

**Bot Studio.** Each connected Page has its own draft, published configuration, history, knowledge selections and activation switch. Employees can import onboarding data and Facebook captions for review. An exported JSON file also works during onboarding before connecting a Page. Optional screenshot transcription uses `MORI_VISION_MODEL` and OpenRouter after user confirmation. The import may omit inaccessible posts and media without text. Verify prices, promotions and dates before publishing.

**Contacts.** Use **Edit & share** in a profile to update contact information, choose an owner, view recent activity or share a contact with an employee who has Page access. **Shared with me** filters these contacts. Eligible inbound Messenger conversations request profile details with the matching Page token. Use **Look up names** for existing unnamed contacts in batches. Meta profile access can be unavailable. A locally edited name always takes priority. Check the Business Asset User Profile Access feature in Meta App Review.

**Guided conversations.** Configure and publish ordered questions for each Page in Bot studio. Required answers are collected before intake finishes. Supported field types are text, email, phone, number, and choice. Optional qualifying answers on choice fields determine qualification. Jev classifies FAQ intent, objections, and requests for human help. It chooses from approved FAQs/retrieved passages; it does not invent free-form answers. Unsupported/uncertain decisions pause the assistant and hand the contact to the team. An agent reply also pauses the assistant. Intake answers and objections stay in the profile. Opt-outs stop follow-ups, including while a person controls the conversation.

**Knowledge and media.** PDF, DOCX, TXT, Markdown, and CSV uploads are extracted and chunked automatically. PostgreSQL full-text indexes retrieve passages; optional embeddings add vector retrieval with reciprocal-rank fusion. Jev selects an approved FAQ or a verbatim passage, guarded by a separate support check. Scanned PDFs need OCR before upload. Knowledge files are limited to 10 MB / 600,000 extracted characters. Media uploads up to 20 MB use signed Cloudinary requests. Images, videos, audio, and PDFs can be attached to FAQs or manually sent in conversations.

**Contacts and orders.** The three stages are qualified, not qualified, and converted. An intake-in-progress contact starts in not qualified. A paid order automatically marks the contact converted and records the earliest currently paid order as the conversion time. Refunding/cancelling the last paid order reverses the conversion and removes its value from reports. Profiles include first inquiry, first conversion, elapsed conversion time, total paid value, form answers, objections, notes, observed hours, and touchpoints. Full-order refunds are supported; partial refunds and inventory are outside this version.

**Follow-through.** Up to seven touchpoints are planned for the seven calendar days after the inquiry. Candidate hours are ranked from inbound activity in the contact's known timezone (workspace timezone if unknown), counting distinct active days per hour. A message burst does not inflate evidence. The UI shows up to five actually observed hours, with evidence labels: low under 3 days, medium from 3, high from 7. These are observations, **not validated predictions of response probability**. Touchpoints are recalculated as new messages arrive. Elapsed slots are skipped; a worker more than three hours late creates a human task rather than sending a burst.

**Reporting.** The calendar, daily creative breakdowns, monthly reports, CSV export, and form patterns use **first-inquiry cohorts**. A later purchase updates the original inquiry day, even in a later month. Choose a creative to isolate attributable customers. Unattributed customers remain in all-creative totals. Form patterns normalize case/spacing; no unsupported semantic grouping is claimed. Each stage/field percentage uses the number of contacts that answered that field. Calendar colors use cohort profit after ad spend and configured operating expenses.

**Ad controls.** Administrators opt in at the workspace and individual-ad levels. The worker can pause underperformers; it does not create campaigns, raise budgets, redistribute budgets, or automatically reactivate ads. It requires a real paid-order AOV, three complete spend days (today excluded), recent spend syncs, average daily spend reaching `AOV × multiplier`, and unprofitable inquiry cohorts. Ads producing profitable results are retained. Shared ad-set budgets are imported as context, not treated as a separate budget per ad. By default, sync imports 90 days of Meta daily spend. Align ad-account currency/timezone with the workspace before syncing; incompatible accounts are explicitly skipped with a warning. Attribution is based on signed Messenger ad-referral data, not Meta's modeled attribution.

## Reporting definitions

All stored money uses integer minor units (centavos for PHP). The current expense rule applies consistently to the displayed historical orders.

| Metric | Calculation |
| --- | --- |
| Inquiry day | First inbound interaction in the workspace reporting timezone |
| Revenue / gross | Sum of currently paid orders belonging to that inquiry cohort, including later purchases |
| Paying customers | Distinct contacts with at least one currently paid order |
| Conversion rate | Paying customers ÷ inquiries |
| 24h / 3d / 7d conversion | Contacts whose first currently paid order is within that period of inquiry ÷ cohort inquiries |
| CPA | Daily creative spend ÷ paying customers in that creative's inquiry-day cohort |
| ROAS | Cohort revenue ÷ daily spend |
| AOV | Paid revenue ÷ paid order count, including repeat orders |
| Operating expense | Order amount × configured percentage, per paid order meeting the minimum amount |
| Profit | Revenue − ad spend − operating expenses |

Unknown ratios display **—**, not fabricated zeroes. Refunds remove entire refunded orders from current revenue/customer counts. Recent cohorts have not finished maturing. Qualification counts are exclusive current-stage counts, so converted contacts do not also count in qualified.

## Public policies and privacy requests

Use these public URLs for Mori in the Meta app dashboard.

- [Privacy Policy](https://moriworkspace.vercel.app/privacy-policy)
- [Terms of Service](https://moriworkspace.vercel.app/terms-of-service)
- [User data deletion instructions](https://moriworkspace.vercel.app/data-deletion)

Select the deletion **instructions URL** option. This page accepts human requests. It does not implement Meta's signed server callback.

The application operator should regularly check the private inbox from a trusted terminal with the production database and token encryption key configured. No notification email is sent. The inbox is separate from workspace membership and contains untrusted user submissions.

1. Run `npm run privacy` to list pending reference numbers and dates.
2. Run `npm run privacy -- read <reference>` privately to review a request. Do not paste the output into logs or tickets.
3. Verify identity and scope through the relevant account or business before disclosing or deleting anything. Review connected assets, workspace records and external storage. Reply to the requester through a verified channel.
4. When the matter is resolved and the submission no longer needs to be kept, run `npm run privacy -- close <reference>` to erase that inbox entry. This command only removes the submission. It cannot erase a user's account or customer records.

## Meta setup for live use

1. The production URL and `APP_URL` are `https://moriworkspace.vercel.app`.
   Add that URL to Supabase Auth's Site URL/allowed redirect URLs too. For local email confirmation, allow `http://127.0.0.1:3000`. Use the same hostname as `APP_URL` when opening the app so the OAuth state cookie matches the callback.
2. In the Meta app, configure Facebook Login for business use and register the exact redirect URI: `https://moriworkspace.vercel.app/api/facebook/callback`. This is different from the Supabase Facebook **sign-in** callback above. If using Facebook Login for Business configurations, create a configuration that issues a **User access token**, select the Page permissions below (and ads permissions if needed), and set its ID as the server environment variable `FACEBOOK_CONFIG_ID`. Without a configuration ID, Mori uses explicit permission scopes. System User configurations are not supported by this connection flow.
3. Configure the Messenger webhook: `https://moriworkspace.vercel.app/api/webhooks/facebook`. Use `FACEBOOK_WEBHOOK_VERIFY_TOKEN` from `.env.local` as the verify token.
4. Configure/review the Page permissions: `pages_show_list`, `pages_read_engagement`, `pages_manage_metadata`, and `pages_messaging`. Ad import additionally needs `ads_read` or `ads_management`; ad automation needs `ads_management`. The default scope also requests `business_management`. Missing ad access does not prevent an authorized Page from connecting. Actual access depends on app mode, business verification, review, and the connecting user's permissions. `HUMAN_AGENT` also requires Meta approval.
5. Sign in as an employee. Open **Facebook Pages**, authorize Facebook and explicitly assign the selected assets to a client. Page subscriptions include `messages`, `messaging_postbacks`, and `messaging_referrals` for messages and acquisition attribution.
6. Assign Pages and ad accounts to members, sync ads, upload approved knowledge, and enable the assistant when ready. Ad automation remains off until explicitly enabled.

### If a Facebook Page does not connect

Run `npm run doctor:facebook` to check the actual Meta app credentials, registered app domain, active app-level Messenger subscriptions, public webhook verification/signature rejection, and stored Page tokens/subscriptions. This check does not send messages or change Meta settings. If there are no stored Pages, it reports Page authorization as pending; app credentials cannot establish the connecting person's Page ownership.

- Open Mori at the same origin as `APP_URL` and complete the connection in the same browser within ten minutes. Starting locally while `APP_URL` points to production loses the browser's authorization cookie; Mori now rejects that mismatch before opening Facebook. For local OAuth, configure a public HTTPS tunnel as `APP_URL` and register that exact callback in Meta. Do not mix `localhost`, `127.0.0.1`, tunnel, and production origins.
- In the Facebook consent screen, select the intended Page and grant all four Page permissions. Reconnect to request previously declined permissions. Check that the connecting Facebook profile has Page management and messaging access, including assignment to the Page in the owning business portfolio; access to the Meta developer app alone is insufficient. In development mode, check the connecting person's app role. For other businesses, check the required Advanced Access and App Review status in Meta.
- Both the app and the individual Page must subscribe to Messenger events. Mori subscribes each authorized Page and reads its subscription back before saving it as connected. A verified app webhook alone does not connect a Page. See [Meta's Page subscriptions reference](https://developers.facebook.com/docs/graph-api/reference/page/subscribed_apps/).
- A Page can belong to only one Mori workspace. Resolve an existing workspace connection with that workspace's administrator. A conflicting or inaccessible Page does not roll back other successful Page connections, and an ad-account failure does not roll back Messenger connections.
- Settings displays the specific failure or partial-connection reason, also retained in the workspace audit record after a verified authorization. Server logs identify the failing step and safe Meta error codes without printing access tokens, authorization codes, or provider error text. An empty Page/account result is never reported as a successful connection.

For Business Login configuration details, see [Meta's Facebook Login for Business guide](https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business).

Standard automated messages are permitted only inside the supported standard messaging window. The default is **24 hours** after an inbound message. `HUMAN_AGENT` is available only for manually composed support replies within seven days; the worker never uses that tag. Meta can permit an ad-opened seven-day standard window for eligible first messages. The application supports this behind `FACEBOOK_AD_WINDOW_ENABLED=true`; leave it off until eligibility is confirmed for the actual app/Page. A click/referral alone never opens a messaging window. Scheduled messages outside eligibility become human tasks. Marketing-message opt-in/sponsored-message sending is not implemented.

The webhook validates HMAC signatures and stores events before acknowledgement. Message IDs are deduplicated. First acquisition attribution is preserved when a returning contact clicks another ad. Delivery failures that might have reached Meta are marked for review, without automatic replay. The audit trail records configuration and automation actions.

## Business onboarding

Run `npm run db:migrate` on the primary and the [named migration command](docs/workspace-sharding.md) on each secondary before rolling out this version. Run `npm run db:routes -- --apply` during the offline multi-shard cutover, then enroll the verified Head with `npm run db:agency -- <USER_UUID> "Agency name" [WORKSPACE_UUID ...]`. Reinstall the scheduler on each shard.

New owners enter their business name, customer contact, service area, hours, payment methods and ordering instructions. Only the name is required. Add up to 30 distinct products or services with fixed prices, starting prices or quotes. Prices use the workspace currency and are stored in minor units. In Orders, choosing an item fills in the editable amount and saves its name with the order. Quotes require a manual amount. Later catalog edits leave recorded orders unchanged.

Heads and Team Leaders can edit the profile in **Settings → Business profile & pricing**. Members can read it. Customer replies require an explicit approval at review. Editing answers in the form resets approval. Review the approved answers in the Page draft and publish that version to update the assistant. Approving a profile leaves chatbot and ad automation settings unchanged.

## Database and checks

See [workspace sharding and storage limits](docs/workspace-sharding.md) for multi-database setup. Run `npm run db:capacity` to check all configured databases.

See [audit findings](docs/audit.md) for results and integration limits, and [contact sharding](docs/contact-sharding.md) for the dry run and rollout plan.

Run `npm run doctor:ai` for read-only key, credit and Decisions catalog checks. With a confirmed empty account, run `npm run test:integration:no-credits` against the local server to exercise the actual HTTP 402 response. This command sends synthetic inference requests and can incur charges if credits become available. The successful live extraction tests below require available credits.

With the server at `http://127.0.0.1:3000`, use `npm run test:features`, `npm run test:sync` and `npm run test:tenancy:local`. The local tenancy test processes only the event it creates. These tests create and remove temporary data in the configured Supabase project.

```powershell
npm run lint
npm run db:plan-shards
npm test
npm run test:database
npm run test:tenancy:webhook
npm run test:autofill:live
npm run test:browser
npm run typecheck
npm run build
```

`test:database` tests tenant/Page isolation, token protection, write restrictions, and order/refund consistency inside a rolled-back transaction. `test:browser` uses installed Chrome; change the Playwright channel if necessary. Screenshots are saved under ignored `.local/`.

With the application, worker, and public deployment running, `test:tenancy:webhook` checks separate authenticated tenants, head/admin/member permissions, assigned Pages, role escalation rejection, the public webhook challenge and HMAC signature checks, durable queueing, duplicate suppression, processing by the running worker, and the Meta app’s active subscription. Both API and webhook requests use `APP_URL`. It removes all its temporary records and users and sends no customer messages.

With the local server running, `npm run test:integration` verifies real Supabase authentication and API persistence, automatic indexing, Cloudinary upload, and Messenger event ingestion. It creates an email-confirmed ephemeral test user **without sending email**, then removes its user, workspace, data, and uploaded test media.

## Project layout

- `src/components/`: dashboard/calendar, CRM, inbox, knowledge, settings, and team UI.
- `src/lib/domain.ts`: money, cohorts, contact-hour evidence, eligibility, and ad rules.
- `src/server/`: authenticated DB transactions, Jev, retrieval, Meta, sync, and worker.
- `src/app/api/`: tenant APIs, Facebook OAuth, signed webhook, authenticated cron.
- `supabase/migrations/`: versioned schema, RLS/grants, consistency triggers, referral storage.
- `scripts/`: migrations, connection diagnostics, worker, database/API verification.

Provider references: [OpenRouter Decisions API](https://openrouter.ai/docs/guides/features/decisions), [TypeSafe System One API](https://docs.typesafe.ai/api/system-one), [Meta messaging policy](https://developers.facebook.com/documentation/business-messaging/messenger-platform/policy), [Meta Ads Insights](https://developers.facebook.com/documentation/ads-commerce/marketing-api/insights), [Cloudinary Upload API](https://cloudinary.com/documentation/image_upload_api_reference), [Supabase SSL enforcement](https://supabase.com/docs/guides/platform/ssl-enforcement).
