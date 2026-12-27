import Link from "next/link";
import { DocumentPage } from "../document";

export const metadata = {
  title: "Privacy Policy | Mori Workspace",
  description: "How Mori Workspace uses account, Messenger, Page and advertising data, and how to request access or deletion.",
  alternates: { canonical: "https://moriworkspace.vercel.app/privacy-policy" },
};

export default function PrivacyPolicy() {
  return <DocumentPage title="Privacy Policy"
    summary="This policy explains what Mori Workspace collects when you use Mori or message a business that uses it, who can see that information and how to ask for a copy or deletion."
    sections={[
      { id: "responsibility", title: "Who handles your information", content: <>
        <p>Mori Workspace operates <a href="https://moriworkspace.vercel.app">moriworkspace.vercel.app</a> and the Facebook integration listed as projectmori. We manage your Mori account, service security and requests you send to us.</p>
        <p>A business using Mori decides how to handle its customer conversations, orders and advertising. We process those records on its behalf. If you contacted a business through Messenger, you can contact that Page directly about its use of your information or ask us to help identify the workspace.</p>
      </> },
      { id: "information", title: "Information we collect", content: <ul>
        <li><strong>Account and workspace details.</strong> Your name, email, sign-in identifiers, team role, settings and business information. Facebook sign-in can provide your public profile and email.</li>
        <li><strong>Connected Meta accounts.</strong> Page and ad account names and identifiers, access tokens, permission details, currency, time zone, and information about the assets you authorize.</li>
        <li><strong>Customer records.</strong> Messenger identifiers, messages, attachments, delivery and read events, ad referrals, contact details, form answers, notes, orders, refunds and follow-up history.</li>
        <li><strong>Content and advertising.</strong> Uploaded files, FAQs, ad creatives, daily ad set budgets and performance data such as impressions, clicks and spend.</li>
        <li><strong>Service records.</strong> Session information, request and error logs, network information such as IP addresses, administrative actions and privacy requests.</li>
      </ul> },
      { id: "purposes", title: "How and why we use it", content: <>
        <p>We use account details to sign you in and give you access to the right workspace. We use connected data to receive and send messages, manage orders, track ad performance and report how inquiries lead to sales.</p>
        <p>Where applicable, we process data to provide the service you requested, follow the business’s instructions, meet legal obligations and protect the service against misuse. Where consent is required, you can withdraw it for future processing.</p>
        <p>When a business enables automation, Mori can use AI to extract contact details, identify questions and select replies from approved materials. Answers and message timing can affect lead labels and follow-up schedules. Spending and sales rules can pause ads. These results can be wrong. You can ask the business for a person to review a reply or decision.</p>
      </> },
      { id: "sharing", title: "Who can receive data", content: <>
        <p>Workspace members see records according to their assigned access. Businesses can export information from their workspace.</p>
        <p>Vercel hosts the application. Supabase provides sign-in, databases and file storage. Cloudinary handles uploaded media. Meta processes Facebook, Messenger and advertising activity. Depending on enabled features, relevant text or documents may go to OpenRouter and its model providers, TypeSafe or a configured embedding provider for AI processing and search.</p>
        <p>These providers may process information outside your country. We may also share information when required by law or needed to investigate misuse and protect people or the service.</p>
      </> },
      { id: "retention", title: "Storage, security and retention", content: <>
        <p>Mori uses workspace access controls and encrypts stored Meta tokens. Cookies and browser storage support sign-in, Facebook authorization and a local workspace cache. On a shared device, sign out and clear site data after use.</p>
        <p>Accounts, customer conversations, files, orders and connected assets can remain in Mori while the business uses them. These records do not have a single automatic expiry date. You may request deletion at any time.</p>
        <p>Routine cleanup targets completed webhook events and sync changes after 7 days, referral records after 30 days and audit entries after 90 days. These periods do not delete the underlying messages or orders. Backups may keep copies until they rotate out. Some records may be kept longer for legal obligations, security or disputes.</p>
      </> },
      { id: "rights", title: "Your choices and contact", content: <>
        <p>Use our <Link href="/data-deletion#request">privacy request form</Link> to ask for access, a copy, correction or deletion, to object to processing or to withdraw consent. You can use it without a Mori account. We use the details you submit to verify your identity, find the relevant records, respond and document the outcome.</p>
        <p>You can also remove Mori in Facebook settings or ask the business to stop follow-ups. Depending on where you live, you may have the right to contact your local data protection authority.</p>
        <p>We will post revisions on this page and update the date above.</p>
      </> },
    ]} />;
}
