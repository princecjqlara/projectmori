import Link from "next/link";
import { DocumentPage } from "../document";

export const metadata = {
  title: "Terms of Service | Mori Workspace",
  description: "Terms for using Mori Workspace, including team access, Facebook connections, messaging, advertising and automation.",
  alternates: { canonical: "https://moriworkspace.vercel.app/terms-of-service" },
};

export default function TermsOfService() {
  return <DocumentPage title="Terms of Service"
    summary="These terms cover your use of Mori Workspace to manage customer conversations, orders, Facebook Pages and advertising."
    sections={[
      { id: "accounts", title: "Accounts and team access", content: <>
        <p>By creating an account or using Mori Workspace at <a href="https://moriworkspace.vercel.app">moriworkspace.vercel.app</a>, you agree to these terms. If you use Mori for a business, you must have authority to act for it.</p>
        <p>Keep your credentials private. Give team members only the access they need and remove outdated access. Report suspected misuse through the <Link href="/data-deletion#request">contact form</Link>.</p>
      </> },
      { id: "content", title: "Your content and customers", content: <>
        <p>You retain your rights to the content you provide. You authorize Mori and its service providers to store, process, display and transmit that content as needed to operate the features you use.</p>
        <p>You are responsible for the accuracy of your offers, pricing, replies and orders, and for fulfilling commitments to your customers. Obtain the permissions and provide the notices needed to collect and use customer data. Respect opt-outs and requests for human assistance.</p>
        <p>Our <Link href="/privacy-policy">Privacy Policy</Link> explains how Mori handles information, including data received from Meta.</p>
      </> },
      { id: "meta", title: "Facebook, messaging and advertising", content: <>
        <p>Connect only Pages and accounts you are authorized to manage. Follow Meta’s terms, messaging rules and advertising policies. Meta controls which permissions, content and ads it approves and may limit or revoke access.</p>
        <p>Your business is responsible for advertising charges on its accounts. Disconnecting Mori does not stop running ads. Manage them directly in Meta Ads Manager.</p>
      </> },
      { id: "automation", title: "Automation and acceptable use", content: <>
        <p>Review automated replies, extracted details, lead labels and ad rules. AI can make mistakes, and reporting can be incomplete or delayed. Keep human oversight of customer commitments and spending.</p>
        <p>Do not use Mori for spam, deception, harassment, unauthorized tracking, unlawful content or infringement of others’ rights. Do not bypass account controls, access another workspace without permission or disrupt the service.</p>
      </> },
      { id: "availability", title: "Availability and ending use", content: <>
        <p>Outages, permission changes and third-party services may interrupt delivery, reporting or automation. Mori cannot guarantee sales, ad performance or uninterrupted operation. Nothing in these terms limits rights or remedies that applicable law protects.</p>
        <p>We may restrict access to address misuse, security risks or legal requirements. You may stop using Mori, revoke connected permissions and <Link href="/data-deletion">request deletion</Link>. Export records you need before requesting removal.</p>
      </> },
      { id: "contact", title: "Questions and changes", content: <>
        <p>We publish revised terms here with an updated date. For questions about these terms, use the <Link href="/data-deletion#request">contact form</Link> and select “Other question”.</p>
      </> },
    ]} />;
}
