"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const RESEND_SECONDS = 30;

/** "5415551234" / "+15415551234" → "(541) 555-1234"; anything else as typed. */
function prettyPhone(raw: string): string {
  const d = raw.replace(/\D/g, "").replace(/^1(\d{10})$/, "$1");
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : raw.trim();
}

/** Step 1: phone → text a code. Step 2: the code → cookie + redirect to their dashboard. */
export function LoginForm() {
  const [phone, setPhone] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wait, setWait] = useState(0);
  const codeRef = useRef<HTMLInputElement>(null);
  const phoneRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  const start = async (number: string, website = "") => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/a/login/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: number, website }),
      });
      const data = (await res.json().catch(() => null)) as { ok: true } | { ok: false; error?: string } | null;
      if (!data || !data.ok) {
        setError((data && !data.ok && data.error) || "Something went wrong. Please try again.");
        return;
      }
      setPhone(number);
      setSent(true);
      setWait(RESEND_SECONDS);
      setTimeout(() => codeRef.current?.focus(), 50);
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  const verify = async (code: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/a/login/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone, code }),
      });
      const data = (await res.json().catch(() => null)) as { ok: true; url: string } | { ok: false; error?: string } | null;
      if (data && data.ok) {
        window.location.href = data.url;
        return;
      }
      setError((data && !data.ok && data.error) || "That code didn't work. Try again.");
      setBusy(false);
    } catch {
      setError("Something went wrong. Please try again.");
      setBusy(false);
    }
  };

  const errorLine = error && (
    <p className="text-sm text-destructive" role="alert">
      {error}
    </p>
  );

  return (
    <div className="rounded-xl border bg-card p-5 shadow-sm sm:p-6">
      {!sent ? (
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            // From FormData, so autofill that skips onChange still counts.
            const fd = new FormData(e.currentTarget);
            const number = String(fd.get("phone") ?? "").trim();
            if (number.replace(/\D/g, "").length < 10) {
              setError("Enter your 10-digit mobile number.");
              phoneRef.current?.focus();
              return;
            }
            void start(number, String(fd.get("website") ?? ""));
          }}
        >
          <h1 className="text-lg font-semibold tracking-tight">View your bookings</h1>
          <p className="mt-1 text-sm text-muted-foreground">Enter the mobile number we have on file. We&apos;ll text you a code.</p>
          <div className="mt-5 space-y-1.5">
            <Label htmlFor="login-phone">Mobile number</Label>
            <Input
              id="login-phone"
              ref={phoneRef}
              name="phone"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              enterKeyHint="send"
              defaultValue={phone}
              placeholder="(541) 555-1234"
              aria-invalid={error ? true : undefined}
              className="h-11 px-3"
              autoFocus
            />
            {errorLine}
          </div>
          <input type="text" name="website" tabIndex={-1} aria-hidden="true" autoComplete="off" className="absolute -left-[9999px] h-px w-px opacity-0" />
          <Button type="submit" disabled={busy} className="mt-5 h-11 w-full text-base">
            {busy ? <Loader2 className="size-4 animate-spin" /> : "Text me a code"}
          </Button>
        </form>
      ) : (
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            const code = String(new FormData(e.currentTarget).get("code") ?? "").replace(/\s/g, "");
            if (!code) {
              setError("Enter the code from the text.");
              codeRef.current?.focus();
              return;
            }
            void verify(code);
          }}
        >
          <h1 className="text-lg font-semibold tracking-tight">Check your texts</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Enter the code we texted to <span className="font-medium whitespace-nowrap text-foreground">{prettyPhone(phone)}</span>
          </p>
          <div className="mt-5 space-y-1.5">
            <Label htmlFor="login-code" className="sr-only">
              Code
            </Label>
            <Input
              id="login-code"
              ref={codeRef}
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              enterKeyHint="go"
              maxLength={8}
              placeholder="123456"
              aria-invalid={error ? true : undefined}
              className="h-12 px-3 text-center text-xl tracking-[0.3em] tabular-nums md:text-xl"
            />
            {errorLine}
          </div>
          <Button type="submit" disabled={busy} className="mt-5 h-11 w-full text-base">
            {busy ? <Loader2 className="size-4 animate-spin" /> : "Sign in"}
          </Button>
          <div className="mt-4 flex items-center justify-between text-sm">
            <button
              type="button"
              onClick={() => {
                setSent(false);
                setError(null);
              }}
              className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              Use a different number
            </button>
            <button
              type="button"
              disabled={wait > 0 || busy}
              onClick={() => void start(phone)}
              className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline disabled:pointer-events-none disabled:opacity-50"
            >
              {wait > 0 ? `Send a new code (${wait}s)` : "Send a new code"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
