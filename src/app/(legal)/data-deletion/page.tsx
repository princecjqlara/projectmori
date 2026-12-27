import Link from "next/link";
import { DocumentPage } from "../document";
import { PrivacyForm } from "./privacy-form";

export const metadata = {
  title: "User Data Deletion | Mori Workspace",
  description: "Request deletion of your Mori Workspace account, Facebook data or Messenger records. No sign-in required.",
  alternates: { canonical: "https://moriworkspace.vercel.app/data-deletion" },
};

export default function DataDeletion() {
  return <DocumentPage title="User data deletion"
    summary="Ask Mori Workspace to delete your account, data received from Facebook or a specific conversation. You can send a request even if you no longer have access to your account."
    sections={[
      { id: "request", title: "Send a privacy request", content: <>
        <p>Enter an email you can access. Choose what you want removed and identify the workspace or Facebook Page if you know it. For a conversation, include the approximate date and the name you used on Messenger.</p>
        <PrivacyForm />
      </> },
      { id: "review", title: "What happens next", content: <ol>
        <li>Save the reference number shown after submission. This confirms that Mori received your request. Deletion is a separate step.</li>
        <li>The Mori operator reviews your request and may contact you at the email you provide to verify your identity or clarify which records you mean. If a business controls the records, we may need to coordinate with that business. You can also message the Page directly.</li>
        <li>After verification, we review the matching account details, Facebook identifiers, access tokens, messages, files and related records. We remove the requested data where applicable and explain the outcome by email. For an update, use this form with your reference number.</li>
      </ol> },
      { id: "disconnect", title: "Remove Facebook access", content: <>
        <p>To stop future access, open Facebook Settings and look under <a href="https://www.facebook.com/settings?tab=applications">Apps and websites</a> or <a href="https://www.facebook.com/settings?tab=business_tools">Business integrations</a>. Find <strong>projectmori</strong> or <strong>Mori Workspace</strong>, choose Remove and confirm.</p>
        <p>Removing the connection does not erase copies already stored by Mori. Use the form above for those records. Removing Mori data does not delete your Facebook account, remove posts or stop ads on Meta.</p>
      </> },
      { id: "scope", title: "What may remain", content: <>
        <p>A business may need to retain transaction records. Limited information may also be needed for legal obligations, security or disputes. Backup copies may remain until those backups expire. Files already exported by a business are under its control.</p>
        <p>To clear local copies on a shared browser, sign out and clear site data for moriworkspace.vercel.app. See our <Link href="/privacy-policy">Privacy Policy</Link> for details.</p>
      </> },
    ]} />;
}
