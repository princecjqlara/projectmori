# Organization and client operations

Apply all schema migrations and prepare the routing directory on every database before starting the updated application. Keep existing production workers stopped during cutover. Apply the Auth configuration for invitation-only use on the primary and keep Auth disabled on secondary projects.

## Enroll a trusted Head

A database operator must choose a verified Supabase user ID. For a fresh installation, create or invite the operator in Supabase Auth and complete verification first. Confirm that each legacy business UUID belongs to the intended organization and that the selected operator already has its Head membership. An existing workspace role alone does not activate organization management.

```powershell
npx tsx scripts/bootstrap-agency.ts <USER_UUID> "Agency name" [LEGACY_WORKSPACE_UUID ...]
```

Run the same command with the same Head and organization name to attach additional existing workspaces. Without any workspace IDs the operator starts with an empty client list. Existing business records stay on their shards. Enroll existing internal users from **Team access** and review Page assignments before rollout. Existing legacy tenant memberships should be audited for business and Page access before handing over client logins.

## Provision a client

1. Head or Team Leader invites employees in **Team access**. A new employee can create a business even before an assignment. A Team Leader can invite Staff who report to that leader.
2. An employee opens **Clients** and creates a client account. The creator receives their own role, along with the Head and their assigned Team Leader. Nobody receives a higher role through creation.
3. The team invites the business representative under **Onboarding**. They can save a draft, preview answers and submit details for review before Facebook is connected. If email delivery fails, use the existing business record to retry. An invitation grants access to the entire selected business portal.
4. The Head or an authorized Team Leader uses **Team access** to grant or revoke employee access. A Team Leader can assign only Staff who report to them, within the Pages they control. Granting an employee a client without any Page selections gives business onboarding access.
5. Use **Facebook Pages** to assign a discovered Page. Review drafts in **Bot studio** before publishing.
6. A Head or Team Leader saves a monthly plan or trial in **Plan & usage**. New clients start pending and automated replies stay unavailable until activation. Imported legacy workspaces retain their previous behavior until a plan is set up.
7. Archive a business to suspend access and automation. Only the Head can restore it.

## Turning Page posts into bot answers

A client can load a Facebook JSON export in **Onboarding** before connecting a Page. Choose the relevant posts, check any prices and dates, and save the edited answers. In **Bot studio**, select the correct Page and review the onboarding suggestions before publishing.

Employees can also use **Facebook posts** in Bot studio to analyze the connected Page. Mori requests published posts in batches of 50 using the existing server-side Graph client. The [Meta Node.js Business SDK](https://github.com/meta/facebook-nodejs-business-sdk) is a useful reference for cursor pagination. Mori reads the next cursor, keeps tokens on the server, and stores captions against the client and Page. Reimporting updates existing records. Availability depends on Facebook permissions and the returned history. Posts without text are skipped. JSON imports accept up to 1,000 entries per file.

Check suggested answers for conflicting prices, expired promotions and private information. Keep only the answers you want customers to see. Publishing creates a version of the Page bot. Confirm its on/off state and the client's subscription before testing Messenger.

## Subscription accounting

Each plan covers a calendar month beginning at midnight in the workspace time zone. Grace is measured in 24-hour intervals. Record receipts manually with unique references and renew the period explicitly. The ledger does not charge cards, send renewal email or involve a payment gateway. The overview flags renewals due in the next seven days. The subscription gate checks dates and state. A configured token allowance or USD spend ceiling blocks further model calls when the remaining budget cannot cover the configured reserve. A missing provider price blocks the next call under a cost ceiling. Missing token counts have the same effect under a token allowance. A final call can exceed the reserve. Reconcile interrupted requests and unreported charges with provider records. The [rollout guide](reliability-rollout.md) describes the settings.

A Head can suspend a Team Leader or Staff login. This blocks access centrally and clears business memberships and contact assignments. Restoration repeats cleanup before enabling login. Grant access again explicitly. A Head or Team Leader can remove a client representative from an individual business.

Provider cost reporting uses recorded calls. Incomplete usage is marked as such. Head profitability is an estimate from this period's receipts, user-entered infrastructure allocation and exchange rate, and recorded provider costs. These two calculator inputs are local to the preview. Team Leaders and Staff see usage on assigned Pages only. The client portal excludes provider prices.

## Local verification

Run `npm test` for normal tests. To exercise the agency API with actual SQL migrations, use a disposable PostgreSQL cluster on loopback with local admin access. This suite substitutes Auth identities and never invokes external email delivery.

```powershell
$env:MORI_TEST_PG_PORT = "<PORT>"
npx vitest run tests/agency-local.test.ts
```
