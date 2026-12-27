# Mori Workspace | Meta App Review drafts

These drafts describe the current implementation of projectmori. Match them to the questions shown in the dashboard before submission. The operator notes at the end are for preparation only.

## What does your app do?

Mori Workspace helps businesses manage Messenger inquiries, customer records, orders and advertising in one workspace. An assigned employee authorizes the Facebook Pages and ad accounts the team uses. Team members can reply to inquiries, record sales and compare those sales with ad spend.

## Why do you need Advanced Access?

We want businesses outside our development team to connect the Pages and ad accounts they manage. Their administrators choose which assets to authorize and assign the appropriate access to their staff. Each workspace keeps its own connections and records.

## How can a reviewer test the app?

1. Open [Mori sign-in](https://moriworkspace.vercel.app/sign-in) and sign in with a dedicated review account that has assigned employee access.
2. Go to **Facebook Pages**. Choose **Connect Facebook** and authorize the intended test Page and ad account.
3. Select the review client, assign each intended asset and confirm it appears under assigned assets.
4. For Messenger, send a message to the test Page from an eligible test profile. Open **Conversations**, select the conversation and reply. Check that the reply arrives in Messenger.
5. For reporting, open **Ad creatives → Sync from Meta**. Inspect the imported ads and daily performance for a test account whose currency and time zone match the workspace.

## How is each permission used?

### pages_show_list

Mori lists Pages available to the person connecting Facebook. The business can confirm which authorized Pages are connected and assign team members to the right Page. This keeps messages associated with the correct business.

### pages_read_engagement

Mori checks for this permission before retrieving the identifiers and names of authorized Pages. Employees use the names to confirm which Pages are connected. Authorized employees can also retrieve Page-authored captions to prepare suggested responses for review.

### pages_manage_metadata

Mori subscribes the selected Page to Messenger events and reads the subscription back to verify it. These notifications let the team receive inquiries, postbacks, referral information and delivery or read events in its workspace.

### Business Asset User Profile Access

When someone messages a connected Page, Mori requests their available name and picture to help the assigned team recognize the conversation. Missing profiles use a distinct fallback label.

### pages_messaging

Mori receives messages sent to the connected Page and allows authorized staff to respond as the Page. When enabled, an assistant can collect inquiry details or select an approved answer. Staff can take over the conversation. Mori checks messaging eligibility before sending and stops automated follow-ups after an opt-out.

### ads_read

Mori retrieves ad names, delivery status, creative information, daily spend, impressions and clicks for authorized ad accounts. Businesses can compare advertising costs with customer inquiries and orders recorded in the same workspace.

### ads_management

Administrators can enable rules to pause underperforming ads. Mori checks that automation is enabled for both the workspace and the individual ad and that the spend data is current before pausing an ad.

## How do you protect and delete data?

Mori checks workspace membership and resource access and keeps encrypted Meta tokens on the server. Anyone can file a privacy request without signing in and receive a reference number. Requests are encrypted and reviewed manually. The operator verifies identity and scope before acting on a request.

- [Privacy Policy](https://moriworkspace.vercel.app/privacy-policy)
- [Terms of Service](https://moriworkspace.vercel.app/terms-of-service)
- [User data deletion instructions](https://moriworkspace.vercel.app/data-deletion)

## Operator notes — keep out of submitted answers

- Provide dedicated reviewer access through Meta’s secure fields. Do not share a personal login, production credentials or customer records. Record the steps using authorized test assets. See [Meta’s App Review guide](https://developers.facebook.com/docs/resp-plat-initiatives/app-review/introduction/).
- The default login also requests `business_management`. Confirm whether the connected assets require it before requesting review. Only describe actions you can demonstrate.
- Check the actual data flows and agreements for Vercel, Supabase, Cloudinary, Meta and any enabled AI providers before completing processor questions. Verify legal entity, business address, public contact, handling of government requests, incident history and any compliance attestations with the operator.
- Privacy requests require manual monitoring with `npm run privacy`. No automatic deletion callback or email notification is configured.
