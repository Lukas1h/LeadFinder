"use client";

import { useRef, useState } from "react";
import { Noto_Serif, Outfit } from "next/font/google";
import { quoteServices, resolveMenu, servicePrice, type MenuService, type PricingMenu } from "@/lib/pricingMenu";
import type { PortfolioPrices } from "@/lib/portfolioPrices";

// Same brand pairing as the agent page (portfolio/[slug]/view.tsx).
const notoSerif = Noto_Serif({ subsets: ["latin"], weight: ["400", "700"], variable: "--font-portfolio-serif" });
const outfit = Outfit({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-portfolio-sans" });

const serif = "font-[family-name:var(--font-portfolio-serif)]";

// Order of the tiles; floorPlan and reel only show in markets with a pricing menu.
const SERVICES = [
  { key: "photos", label: "Photos" },
  { key: "drone", label: "Drone" },
  { key: "floorPlan", label: "Floor plan" },
  { key: "tour3d", label: "3D Tour" },
  { key: "reel", label: "Reel" },
  { key: "video", label: "Video" },
] as const;
type Service = (typeof SERVICES)[number]["key"];
/** Booking key → pricing-menu service (same mapping as lib/bookingRequests.ts). */
const toMenu = (s: Service): MenuService => (s === "tour3d" ? "zillow3d" : s);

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
  menu,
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
  prices: PortfolioPrices | null;
  /** The market's packages; null = the original tiles and bundle hint. */
  menu: PricingMenu | null;
  days: { date: string; label: string }[];
  backHref: string;
}) {
  const [step, setStep] = useState(0);
  const [picked, setPicked] = useState<Service[]>([]);
  // The 3D tile only where the page's market offers Zillow 3D (Portland,
  // 2026-12-09); the plain /book doesn't know the market, so it has none.
  // With a menu: every service the market prices above 0.
  const services = SERVICES.filter((s) =>
    prices && menu ? servicePrice(prices, toMenu(s.key)) > 0 : s.key === "tour3d" ? (prices?.zillow3d ?? 0) > 0 : s.key !== "floorPlan" && s.key !== "reel"
  );
  const packages = prices && menu ? (resolveMenu(prices, menu)?.packages ?? []) : [];
  const [address, setAddress] = useState("");
  const [dates, setDates] = useState<string[]>([]);
  const [anyDay, setAnyDay] = useState(false);
  const [name, setName] = useState(agentName && agentPhone ? agentName : "");
  const [phone, setPhone] = useState(agentName && agentPhone ? agentPhone : "");
  const [notes, setNotes] = useState("");
  const [website, setWebsite] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [whereError, setWhereError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ address?: string; name?: string; phone?: string }>({});
  const [done, setDone] = useState<{ firstName: string | null; total: number | null; address: string } | null>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const addressFinalRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const phoneRef = useRef<HTMLInputElement>(null);

  const lukasPretty = formatPhone(lukasPhone);
  const smsHref = `sms:${lukasPhone}`;

  const go = (n: number) => {
    setStep(n);
    setWhereError(null);
    setFieldErrors({});
    setTimeout(() => {
      const target = n === 1 ? addressRef : n === 3 ? (address.trim().length < 4 ? addressFinalRef : !name ? nameRef : null) : null;
      target?.current?.focus({ preventScroll: true });
    }, 350);
  };

  const toggleService = (s: Service) =>
    setPicked((cur) => (cur.includes(s) ? cur.filter((x) => x !== s) : SERVICES.map((o) => o.key).filter((k) => k === s || cur.includes(k))));

  const toggleDay = (d: string) => {
    setAnyDay(false);
    setDates((cur) => (cur.includes(d) ? cur.filter((x) => x !== d) : days.map((x) => x.date).filter((x) => x === d || cur.includes(x))));
  };

  const priceFor = (s: Service) =>
    !prices
      ? null
      : menu
        ? `${s === "photos" ? "" : "+"}$${servicePrice(prices, toMenu(s)).toLocaleString("en-US")}`
        : s === "photos"
          ? `$${prices.photo}`
          : s === "tour3d"
            ? `+$${prices.zillow3d}`
            : s === "drone"
              ? `+$${prices.drone}`
              : `$${prices.video}`;

  // The live quote (menu markets): cheapest package + extras for what's picked.
  const quote = prices && menu ? quoteServices(prices, menu, picked.map(toMenu)) : null;
  const quotePkg = quote?.packageKey ? packages.find((x) => x.key === quote.packageKey) : undefined;
  // Services the package adds that they didn't pick ("floor plan included").
  const quoteBonus = quotePkg
    ? SERVICES.filter((s) => quotePkg.includes.includes(toMenu(s.key)) && !picked.includes(s.key) && !(s.key === "floorPlan" && picked.includes("tour3d"))).map((s) => s.label.toLowerCase())
    : [];
  const pickPackage = (includes: MenuService[]) =>
    setPicked(SERVICES.map((o) => o.key).filter((k) => includes.includes(toMenu(k))));
  const samePick = (includes: MenuService[]) =>
    picked.length === includes.length && picked.every((k) => includes.includes(toMenu(k)));

  /**
   * Reads the final step's inputs from the form itself, not React state: iOS
   * and Chrome autofill can fill a field without firing onChange, which left
   * the state holding the wrong address while the agent saw the right one.
   * Same 4-character rule the server (lib/bookingRequests.ts) applies, so an
   * address that got through step 2 can't dead-end here.
   */
  const submit = async (form: HTMLFormElement) => {
    if (submitting) return;
    const formData = new FormData(form);
    const value = (key: string) => String(formData.get(key) ?? "").trim();
    const typedAddress = value("address").slice(0, 300);
    const typedName = value("name").slice(0, 120);
    const typedPhone = value("phone");
    const typedNotes = value("notes").slice(0, 1000);
    const phoneDigits = typedPhone.replace(/\D/g, "").replace(/^1(\d{10})$/, "$1");

    const next: { address?: string; name?: string; phone?: string } = {};
    if (typedAddress.length < 4) next.address = "Enter the listing's address.";
    if (!typedName) next.name = "Enter your name.";
    if (phoneDigits.length !== 10) next.phone = "Enter a 10-digit phone number.";
    setFieldErrors(next);
    if (next.address) {
      addressFinalRef.current?.focus({ preventScroll: true });
      return;
    }
    if (next.name) {
      nameRef.current?.focus({ preventScroll: true });
      return;
    }
    if (next.phone) {
      phoneRef.current?.focus({ preventScroll: true });
      return;
    }

    setAddress(typedAddress);
    setName(typedName);
    setPhone(typedPhone);
    setNotes(typedNotes);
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
          address: typedAddress,
          dates: anyDay ? [] : dates,
          name: typedName,
          phone: typedPhone,
          notes: typedNotes,
          website,
        }),
      });
      const data = (await res.json().catch(() => null)) as { ok: true; firstName?: string | null; items?: { amount: number }[] } | { ok: false; error?: string } | null;
      if (data && data.ok) {
        setDone({
          firstName: data.firstName ?? null,
          total: data.items?.length ? data.items.reduce((t, i) => t + i.amount, 0) : null,
          address: typedAddress,
        });
        window.scrollTo({ top: 0, behavior: "smooth" });
      } else {
        const message = (data && !data.ok && data.error) || "";
        // Put the server's complaint under the field it belongs to, so it is
        // always fixable from the step the agent is on.
        if (/address/i.test(message)) setFieldErrors({ address: message });
        else if (/name/i.test(message)) setFieldErrors({ name: message });
        else if (/phone/i.test(message)) setFieldErrors({ phone: message });
        else setError(message);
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
                  ["What", quote ? quote.lines.map((l) => l.description).join(" + ") : serviceLabels.join(" + ")],
                  ["Where", done.address],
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
                    {packages.length > 0 && (
                      <div className="mt-5">
                        <p className="text-xs font-medium uppercase tracking-[0.2em] text-[#181A1C]/50">Packages</p>
                        <div className="mt-2 grid grid-cols-2 gap-2 sm:gap-3">
                          {packages.map((pkg) => {
                            const on = samePick(pkg.includes);
                            return (
                              <button
                                key={pkg.key}
                                type="button"
                                aria-pressed={on}
                                onClick={() => pickPackage(pkg.includes)}
                                className={`flex min-h-16 flex-col items-start justify-center gap-0.5 border px-3 py-2 text-left transition ${
                                  on
                                    ? "border-[#181A1C] bg-[#181A1C] text-white"
                                    : pkg.featured
                                      ? "border-[#D67F1F] bg-[#F9F4F1] text-[#181A1C] hover:border-[#181A1C]"
                                      : "border-[#181A1C]/20 bg-white text-[#181A1C] hover:border-[#181A1C]"
                                }`}
                              >
                                <span className="text-sm font-medium leading-tight">{pkg.name}</span>
                                <span className={`text-xs ${on ? "text-white/70" : "text-[#995000]"}`}>${pkg.price.toLocaleString("en-US")}</span>
                              </button>
                            );
                          })}
                        </div>
                        <p className="mt-5 text-xs font-medium uppercase tracking-[0.2em] text-[#181A1C]/50">Or pick services</p>
                      </div>
                    )}
                    <div
                      className={`grid gap-2 sm:gap-3 ${packages.length > 0 ? "mt-2" : "mt-5"} ${
                        services.length === 4 ? "grid-cols-2 sm:grid-cols-4" : services.length <= 3 ? "grid-cols-3" : "grid-cols-2 sm:grid-cols-3"
                      }`}
                    >
                      {services.map((s) => {
                        const on = picked.includes(s.key);
                        return (
                          <button
                            key={s.key}
                            type="button"
                            aria-pressed={on}
                            onClick={() => toggleService(s.key)}
                            className={`flex ${menu ? "h-20" : "h-24"} flex-col items-center justify-center gap-1.5 border px-1 transition sm:h-28 ${
                              on ? "border-[#181A1C] bg-[#181A1C] text-white" : "border-[#181A1C]/20 bg-white text-[#181A1C] hover:border-[#181A1C]"
                            }`}
                          >
                            <span className="text-sm font-medium uppercase tracking-[0.2em] sm:text-base">{s.label}</span>
                            {prices && <span className={`text-xs ${on ? "text-white/70" : "text-[#181A1C]/55"}`}>{priceFor(s.key)}</span>}
                          </button>
                        );
                      })}
                    </div>
                    {menu ? (
                      quote && (
                        <p className="mt-3 text-sm text-[#995000]">
                          {quotePkg ? `${quotePkg.name} — ` : "Total: "}${quote.total.toLocaleString("en-US")}
                          {quoteBonus.length ? ` (${quoteBonus.join(", ")} included)` : ""}
                        </p>
                      )
                    ) : prices && picked.includes("photos") && picked.includes("drone") && picked.includes("video") ? (
                      <p className="mt-3 text-sm text-[#995000]">
                        Photo + Video + Drone bundle: ${prices.bundle}
                      </p>
                    ) : prices && prices.listingPackage > 0 && picked.includes("photos") && picked.includes("tour3d") ? (
                      <p className="mt-3 text-sm text-[#995000]">Listing Package: ${prices.listingPackage}</p>
                    ) : null}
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
                      // Same rule as the server, so a too-short address is
                      // stopped here — where the field is — not at the end.
                      if (address.trim().length < 4) {
                        setWhereError("Enter the listing's address.");
                        addressRef.current?.focus({ preventScroll: true });
                        return;
                      }
                      setWhereError(null);
                      go(2);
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
                      onChange={(e) => {
                        setAddress(e.target.value);
                        if (whereError) setWhereError(null);
                      }}
                      placeholder="123 Main St, Portland"
                      autoComplete="street-address"
                      enterKeyHint="next"
                      aria-invalid={whereError ? true : undefined}
                      className={`mt-5 ${inputCls}`}
                    />
                    {whereError && (
                      <p className="mt-2 text-sm text-[#B42318]" role="alert">
                        {whereError}
                      </p>
                    )}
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
                      void submit(e.currentTarget);
                    }}
                  >
                    <h2 className={questionCls}>Your info</h2>
                    <p className={hintCls}>
                      {serviceLabels.join(" + ")}
                      {dayLabels.length ? ` · ${dayLabels.join(", ")}` : ""}
                    </p>

                    {/* The address again, editable: if it was missed or an
                        autofill cleared it, the fix is right where the error is. */}
                    <label
                      htmlFor="book-address-final"
                      className="mt-5 block text-xs font-medium uppercase tracking-[0.2em] text-[#181A1C]/50"
                    >
                      Listing address
                    </label>
                    <input
                      id="book-address-final"
                      name="address"
                      ref={addressFinalRef}
                      type="text"
                      value={address}
                      onChange={(e) => {
                        setAddress(e.target.value);
                        if (fieldErrors.address) setFieldErrors((cur) => ({ ...cur, address: undefined }));
                      }}
                      placeholder="123 Main St, Portland"
                      autoComplete="street-address"
                      enterKeyHint="next"
                      aria-invalid={fieldErrors.address ? true : undefined}
                      className={`mt-2 ${inputCls}`}
                    />
                    {fieldErrors.address && (
                      <p className="mt-2 text-sm text-[#B42318]" role="alert">
                        {fieldErrors.address}
                      </p>
                    )}

                    <div className="mt-4 flex flex-col gap-3">
                      <div>
                        <input
                          ref={nameRef}
                          name="name"
                          type="text"
                          aria-label="Name"
                          value={name}
                          onChange={(e) => {
                            setName(e.target.value);
                            if (fieldErrors.name) setFieldErrors((cur) => ({ ...cur, name: undefined }));
                          }}
                          placeholder="Name"
                          autoComplete="name"
                          enterKeyHint="next"
                          aria-invalid={fieldErrors.name ? true : undefined}
                          className={inputCls}
                        />
                        {fieldErrors.name && (
                          <p className="mt-2 text-sm text-[#B42318]" role="alert">
                            {fieldErrors.name}
                          </p>
                        )}
                      </div>
                      <div>
                        <input
                          ref={phoneRef}
                          name="phone"
                          type="tel"
                          aria-label="Mobile phone"
                          value={phone}
                          onChange={(e) => {
                            setPhone(e.target.value);
                            if (fieldErrors.phone) setFieldErrors((cur) => ({ ...cur, phone: undefined }));
                          }}
                          placeholder="Mobile phone"
                          autoComplete="tel"
                          enterKeyHint="next"
                          aria-invalid={fieldErrors.phone ? true : undefined}
                          className={inputCls}
                        />
                        {fieldErrors.phone && (
                          <p className="mt-2 text-sm text-[#B42318]" role="alert">
                            {fieldErrors.phone}
                          </p>
                        )}
                      </div>
                      <input
                        name="notes"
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
                    <button type="submit" disabled={submitting} className={`mt-6 ${primaryBtn}`}>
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
