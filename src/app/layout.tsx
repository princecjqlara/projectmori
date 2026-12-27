import type { Metadata } from "next";
import "./globals.css";
export const metadata: Metadata = {
  icons: {
    icon: { url: "/favicon.svg", type: "image/svg+xml", sizes: "any" },
    apple: "/mori-logo.png",
  },
  openGraph: {
    siteName: "Mori Workspace",
    images: [{ url: "https://moriworkspace.vercel.app/mori-logo.png", width: 1254, height: 1254, alt: "Mori" }],
  },
  title: "Mori — Conversations to customers",
  description:
    "Your conversations, customers, and campaign performance. Together in one thoughtful workspace.",
};
export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
