"use client";

import { useRef, useState } from "react";
import { Noto_Serif, Outfit } from "next/font/google";

// Same brand pairing as the agent page (portfolio/[slug]/view.tsx).
const notoSerif = Noto_Serif({ subsets: ["latin"], weight: ["400", "700"], variable: "--font-portfolio-serif" });
const outfit = Outfit({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-portfolio-sans" });

const serif = "font-[family-name:var(--font-portfolio-serif)]";

const SERVICES = [
  { key: "photos", label: "Photos" },
  { key: "drone", label: "Drone" },
  { key: "video", label: "Video" },
] as const;
type Service = (typeof SERVICES)[number]["key"];

const primaryBtn =
  "inline-flex min-h-14 w-full items-center justify-center border border-[#181A1C] bg-[#181A1C] text-[14px] font-medium uppercase tracking-[0.3em] text-white transition hover:bg-white hover:text-[#181A1C] disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-[#181A1C] disabled:hover:text-white";
const inputCls =
  "min-h-14 w-full border border-[#181A1C]/20 bg-white px-4 text-base text-[#181A1C] placeholder:text-[#181A1C]/35 outline-none transition focus:border-[#D67F1F]";
const questionCls = `${serif} text-2xl font-bold tracking-tight text-[#181A1C]`;
const hintCls = "mt-2 text-sm text-[#181A1C]/60";
const linkCls = "text-[#995000] underline underline-offset-4 hover:text-[#D67F1F]";

/** "+15414303372" → "(541) 430-3372". */
function formatPhone(e164: string): string {
  const d = e164.replace(/\D/g, "").slice(-10);
  return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
}

export function BookingPage({
  p,
  a,
  area,
  agentName,
  agentPhone,
  lukasPhone,
  prices,
  days,
  backHref,
}: {
  p: string | null;
  a: string | null;
  area: string;
  agentName: string | null;
  agentPhone: string | null;
  lukasPhone: string;
  /** Null on the plain /book: the area isn't known until the address, so no prices on the tiles. */
  prices: { photo: number; drone: number; video: number; bundle: number } | null;
  days: { date: string; label: string }[];
  backHref: string;
}) {
  const [step, setStep] = useState(0);
  const [picked, setPicked] = useState<Service[]>([]);
  const [address, setAddress] = useState("");
  const [dates, setDates] = useState<string[]>([]);
  const [anyDay, setAnyDay] = useState(false);
  const [name, setName] = useState(agentName && agentPhone ? agentName : "");
  const [phone, setPhone] = useState(agentName && agentPhone ? agentPhone : "");
  const [notes, setNotes] = useState("");
  const [website, setWebsite] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ firstName: string | null; total: number | null } | null>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const lukasPretty = formatPhone(lukasPhone);
  const smsHref = `sms:${lukasPhone}`;

  const go = (n: number) => {
    setStep(n);
    setTimeout(() => (n === 1 ? addressRef : n === 3 && !name ? nameRef : null)?.current?.focus({ preventScroll: true }), 350);
  };

  const toggleService = (s: Service) =>
    setPicked((cur) => (cur.includes(s) ? cur.filter((x) => x !== s) : SERVICES.map((o) => o.key).filter((k) => k === s || cur.includes(k))));

  const toggleDay = (d: string) => {
    setAnyDay(false);
    setDates((cur) => (cur.includes(d) ? cur.filter((x) => x !== d) : days.map((x) => x.date).filter((x) => x === d || cur.includes(x))));
  };

  const priceFor = (s: Service) =>
    !prices ? null : s === "photos" ? `$${prices.photo}` : s === "drone" ? `+$${prices.drone}` : `$${prices.video}`;

  const canBook = name.trim() !== "" && phone.trim() !== "" && !submitting;

  const submit = async () => {
    if (!canBook) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/book", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          p,
          a,
          services: picked,
          address: address.trim(),
          dates: anyDay ? [] : dates,
          name: name.trim(),
          phone: phone.trim(),
          notes: notes.trim(),
          website,
        }),
      });
      const data = (await res.json().catch(() => null)) as { ok: true; firstName?: string | null; items?: { amount: number }[] } | { ok: false; error?: string } | null;
      if (data && data.ok) {
        setDone({ firstName: data.firstName ?? null, total: data.items?.length ? data.items.reduce((t, i) => t + i.amount, 0) : null });
        window.scrollTo({ top: 0, behavior: "smooth" });
      } else {
        setError((data && !data.ok && data.error) || "");
      }
    } catch {
      setError("");
    } finally {
      setSubmitting(false);
    }
  };

  const back = (to: number) => (
    <button
      type="button"
      onClick={() => go(to)}
      className="text-xs font-medium uppercase tracking-[0.2em] text-[#995000] transition hover:text-[#D67F1F]"
    >
      &larr; Back
    </button>
  );

  const pane = "w-full flex-shrink-0 px-5 pt-5 pb-6 sm:px-8 sm:pb-8";
  const serviceLabels = SERVICES.filter((s) => picked.includes(s.key)).map((s) => s.label);
  const dayLabels = anyDay ? ["Any day"] : days.filter((d) => dates.includes(d.date)).map((d) => d.label);

  return (
    <div
      className={`${notoSerif.variable} ${outfit.variable} min-h-screen bg-white font-[family-name:var(--font-portfolio-sans)] text-[#181A1C] antialiased`}
    >
      <header className="sticky top-0 z-50 border-b border-[#181A1C]/10 bg-white/85 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1152px] items-center px-[clamp(16px,3vw,24px)] py-5">
          <a href={backHref} className="flex flex-col leading-none text-[#181A1C]">
            <span className={`${serif} text-[clamp(24px,3vw,30px)] font-bold tracking-[-0.025em]`}>Hahn Media</span>
            <span className="mt-0.5 text-[10px] font-medium uppercase tracking-[0.3em] text-[#181A1C]/70">Real Estate Photo &amp; Video</span>
          </a>
        </div>
      </header>

      <main className="px-4 pt-10 pb-16 text-center sm:pt-16">
        <h1 className={`${serif} text-4xl font-bold leading-[1.1] tracking-tight md:text-5xl`}>Book a Shoot</h1>
        <div className="mx-auto mt-5 h-[2px] w-11 bg-[#995000]" />
        <p className="mx-auto mt-5 max-w-md text-base text-[#181A1C]/75 sm:text-lg">
          {area ? `Photos, drone and video in ${area}. ` : ""}Takes a minute &mdash; we&apos;ll text you to confirm the time.
        </p>

        <div className="mx-auto mt-8 max-w-[560px] text-left">
          {done ? (
            <div className="border border-[#181A1C]/10 bg-white px-5 py-7 shadow-[0_6px_24px_rgba(0,0,0,0.08)] sm:px-8">
              <h2 className={questionCls}>You&apos;re booked{done.firstName ? `, ${done.firstName}` : ""}!</h2>
              <p className={hintCls}>We&apos;ll text you shortly to confirm the time.</p>
              <dl className="mt-6 border-t border-[#181A1C]/15 text-sm">
                {[
                  ["What", serviceLabels.join(" + ")],
                  ["Where", address.trim()],
                  ["When", dayLabels.join(", ")],
                  ...(done.total != null ? [["Price", `$${done.total.toLocaleString("en-US")}`]] : []),
                ].map(([k, v]) => (
                  <div key={k} className="flex gap-4 border-b border-[#181A1C]/15 py-3">
                    <dt className="w-16 shrink-0 text-xs font-medium uppercase tracking-[0.2em] text-[#181A1C]/50">{k}</dt>
                    <dd className="min-w-0">{v}</dd>
                  </div>
                ))}
              </dl>
              <a href={backHref} className={`mt-6 ${primaryBtn}`}>
                Back
              </a>
            </div>
          ) : (
            <div className="border border-[#181A1C]/10 bg-white shadow-[0_6px_24px_rgba(0,0,0,0.08)]">
              <div className="flex items-center justify-between px-5 pt-5 sm:px-8 sm:pt-7">
                <div className="flex min-h-6 items-center">{step > 0 && back(step - 1)}</div>
                <div className="flex items-center gap-3" aria-label={`Step ${step + 1} of 4`}>
                  {[0, 1, 2, 3].map((i) => (
                    <span key={i} className={`h-[6px] w-[6px] transition ${i <= step ? "bg-[#D67F1F]" : "bg-[#181A1C]/15"}`} />
                  ))}
                  <span className="ml-1 text-xs tracking-[0.2em] text-[#181A1C]/50">{step + 1} / 4</span>
                </div>
              </div>

              <div className="overflow-hidden">
                <div className="flex transition-transform duration-300 ease-out" style={{ transform: `translateX(-${step * 100}%)` }}>
                  {/* 1: services */}
                  <div className={pane} inert={step !== 0}>
                    <h2 className={questionCls}>What do you need?</h2>
                    <p className={hintCls}>Pick one or more.</p>
                    <div className="mt-5 grid grid-cols-3 gap-2 sm:gap-3">
                      {SERVICES.map((s) => {
                        const on = picked.includes(s.key);
                        return (
                          <button
                            key={s.key}
                            type="button"
                            aria-pressed={on}
                            onClick={() => toggleService(s.key)}
                            className={`flex h-24 flex-col items-center justify-center gap-1.5 border transition sm:h-28 ${
                              on ? "border-[#181A1C] bg-[#181A1C] text-white" : "border-[#181A1C]/20 bg-white text-[#181A1C] hover:border-[#181A1C]"
                            }`}
                          >
                            <span className="text-sm font-medium uppercase tracking-[0.2em] sm:text-base">{s.label}</span>
                            {prices && <span className={`text-xs ${on ? "text-white/70" : "text-[#181A1C]/55"}`}>{priceFor(s.key)}</span>}
                          </button>
                        );
                      })}
                    </div>
                    {picked.length === 3 && prices && (
                      <p className="mt-3 text-sm text-[#995000]">Photo + Video + Drone bundle: ${prices.bundle}</p>
                    )}
                    <button type="button" disabled={picked.length === 0} onClick={() => go(1)} className={`mt-6 ${primaryBtn}`}>
                      Next
                    </button>
                  </div>

                  {/* 2: address */}
                  <form
                    className={pane}
                    inert={step !== 1}
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (address.trim()) go(2);
                    }}
                  >
                    <label htmlFor="book-address" className={`block ${questionCls}`}>
                      Where&apos;s the listing?
                    </label>
                    <p className={hintCls}>Street and city.</p>
                    <input
                      id="book-address"
                      ref={addressRef}
                      type="text"
                      value={address}
                      onChange={(e) => setAddress(e.target.value)}
                      placeholder="123 Main St, Portland"
                      autoComplete="street-address"
                      enterKeyHint="next"
                      className={`mt-5 ${inputCls}`}
                    />
                    <button type="submit" disabled={!address.trim()} className={`mt-6 ${primaryBtn}`}>
                      Next
                    </button>
                  </form>

                  {/* 3: days */}
                  <div className={pane} inert={step !== 2}>
                    <h2 className={questionCls}>Which days work?</h2>
                    <p className={hintCls}>Pick every day that works &mdash; we&apos;ll match you with a photographer and text you to confirm the time.</p>
                    <div className="mt-5 grid grid-cols-3 gap-2 sm:grid-cols-4">
                      <button
                        type="button"
                        aria-pressed={anyDay}
                        onClick={() => {
                          setAnyDay((v) => !v);
                          setDates([]);
                        }}
                        className={`col-span-3 min-h-12 border text-xs font-medium uppercase tracking-[0.2em] transition sm:col-span-4 ${
                          anyDay ? "border-[#181A1C] bg-[#181A1C] text-white" : "border-[#181A1C]/20 bg-white hover:border-[#181A1C]"
                        }`}
                      >
                        Any day
                      </button>
                      {days.map((d) => {
                        const on = dates.includes(d.date);
                        return (
                          <button
                            key={d.date}
                            type="button"
                            aria-pressed={on}
                            onClick={() => toggleDay(d.date)}
                            className={`min-h-12 border px-1 text-sm transition ${
                              on ? "border-[#181A1C] bg-[#181A1C] text-white" : "border-[#181A1C]/20 bg-white hover:border-[#181A1C]"
                            }`}
                          >
                            {d.label}
                          </button>
                        );
                      })}
                    </div>
                    <button type="button" disabled={!anyDay && dates.length === 0} onClick={() => go(3)} className={`mt-6 ${primaryBtn}`}>
                      Next
                    </button>
                  </div>

                  {/* 4: contact */}
                  <form
                    className={pane}
                    inert={step !== 3}
                    onSubmit={(e) => {
                      e.preventDefault();
                      submit();
                    }}
                  >
                    <h2 className={questionCls}>Your info</h2>
                    <div className="mt-5 flex flex-col gap-3">
                      <input
                        ref={nameRef}
                        type="text"
                        aria-label="Name"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="Name"
                        autoComplete="name"
                        enterKeyHint="next"
                        className={inputCls}
                      />
                      <input
                        type="tel"
                        aria-label="Mobile phone"
                        value={phone}
                        onChange={(e) => setPhone(e.target.value)}
                        placeholder="Mobile phone"
                        autoComplete="tel"
                        enterKeyHint="next"
                        className={inputCls}
                      />
                      <input
                        type="text"
                        aria-label="Anything we should know? (optional)"
                        value={notes}
                        onChange={(e) => setNotes(e.target.value)}
                        placeholder="Anything we should know? (optional)"
                        enterKeyHint="send"
                        className={inputCls}
                      />
                      <input
                        type="text"
                        name="website"
                        tabIndex={-1}
                        aria-hidden="true"
                        autoComplete="off"
                        value={website}
                        onChange={(e) => setWebsite(e.target.value)}
                        className="absolute -left-[9999px] h-px w-px opacity-0"
                      />
                    </div>
                    <button type="submit" disabled={!canBook} className={`mt-6 ${primaryBtn}`}>
                      {submitting ? "Booking…" : "Book shoot"}
                    </button>
                    {error !== null && (
                      <p className="mt-4 text-center text-sm text-[#181A1C]/75" role="alert">
                        {error || (
                          <>
                            Something went wrong &mdash; text us at{" "}
                            <a href={smsHref} className={linkCls}>
                              {lukasPretty}
                            </a>
                          </>
                        )}
                      </p>
                    )}
                  </form>
                </div>
              </div>
            </div>
          )}
          <p className="mt-6 text-center text-sm text-[#181A1C]/60">
            Rather text?{" "}
            <a href={smsHref} className={linkCls}>
              {lukasPretty}
            </a>
          </p>
        </div>
      </main>
    </div>
  );
}
