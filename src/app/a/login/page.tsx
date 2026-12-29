import Link from "next/link";
import type { Metadata } from "next";
import { Wordmark } from "../[token]/Wordmark";
import { LoginForm } from "./LoginForm";

export const metadata: Metadata = { title: "Sign in | Hahn Media", robots: { index: false, follow: false } };

/** Phone sign-in for the agent dashboard: a texted code, then a cookie. */
export default function LoginPage() {
  return (
    <div className="flex min-h-dvh flex-col items-center bg-background px-4 pt-[12dvh] pb-16 font-sans text-foreground antialiased">
      <Wordmark className="text-[24px]" />
      <div className="mt-6 w-full max-w-sm">
        <LoginForm />
        <p className="mt-6 text-center text-sm text-muted-foreground">
          New to Hahn Media?{" "}
          <Link href="/a/book" className="font-medium text-foreground underline underline-offset-4">
            Book a shoot
          </Link>
        </p>
      </div>
    </div>
  );
}
