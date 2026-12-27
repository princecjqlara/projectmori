import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { MoriLogo } from "@/components/mori-logo";
import type { ReactNode } from "react";
import styles from "./document.module.css";

const links = [
  ["/privacy-policy", "Privacy Policy"],
  ["/terms-of-service", "Terms of Service"],
  ["/data-deletion", "User data deletion"],
] as const;

type Section = { id: string; title: string; content: ReactNode };

export function DocumentPage({ title, summary, sections }: {
  title: string; summary: string; sections: Section[];
}) {
  return <div className={styles.page} id="top">
    <header className={styles.header}>
      <Link href="/" className="brand" aria-label="Mori home">
        <MoriLogo />
      </Link>
      <nav aria-label="Policies">
        {links.map(([href, label]) => <Link key={href} href={href}
          aria-current={title === label ? "page" : undefined}>{label}</Link>)}
      </nav>
      <Link href="/sign-in">Sign in <ArrowUpRight size={15} aria-hidden /></Link>
    </header>
    <main>
      <div className={styles.hero}>
        <div>
          <span>Mori Workspace &nbsp; / &nbsp; Updated <time dateTime="2026-12-17">December 17, 2026</time></span>
          <h1>{title}</h1>
          <p>{summary}</p>
        </div>
      </div>
      <div className={styles.body}>
        <nav aria-label="On this page">
          <strong>On this page</strong>
          {sections.map(({ id, title }) => <a key={id} href={`#${id}`}>{title}</a>)}
        </nav>
        <article>
          {sections.map(({ id, title, content }) => <section key={id} id={id}>
            <h2>{title}</h2>
            {content}
          </section>)}
        </article>
      </div>
    </main>
    <footer className={styles.footer}>
      <span>Mori Workspace</span>
      <a href="#top">Back to top ↑</a>
    </footer>
  </div>;
}
