"use client";

import Link from "next/link";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, Check, CheckCircle2, Loader2, X } from "lucide-react";
import {
  addOnPriceFor,
  addOnRows,
  addOnsForPackage,
  bestQuote,
  BOOKING_CALENDAR_DAYS,
  bookingToMenuService,
  DEFAULT_FLYER_QUANTITY,
  emptyPick,
  normalizePick,
  offeredBookingServices,
  packageChecklist,
  packagePick,
  packageStrip,
  PER_IMAGE_COUNTS,
  PREFERRED_TIMES,
  quoteBooking,
  switchNote,
  togglePick,
  upsellFor,
  type AddOnRow,
  type BookingAddOnKey,
  type BookingAddOnOption,
  type BookingMenu,
  type BookingPick,
  type BookingService,
  type PreferredTime,
} from "@/lib/bookingMenu";
import { SERVICE_SHORT_LABELS } from "@/lib/pricingMenu";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

/**
 * The booking carousel (2026-12-29), shared by /a/book and /a/<token>/book.
 * One question per pane, panes slide sideways like the old /book form; the
 * price preview runs quoteBooking client-side, the same code the server bills.
 */

const serviceLabel = (s: BookingService) => SERVICE_SHORT_LABELS[bookingToMenuService(s)];

const STEPS = 5;
const money = (n: number) => `$${n.toLocaleString("en-US")}`;
const dayKey = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const fromKey = (k: string) => new Date(`${k}T12:00:00`);
const chipLabel = (k: string) => fromKey(k).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });

type Done = {
  firstName: string;
  items: { description: string; amount: number }[];
  included: { name: string; note: string }[];
  bookingId: string;
  address: string;
  when: string;
};

export function BookingFlow({
  p,
  a,
  token,
  agent,
  prefill,
  area,
  dashboardHref,
}: {
  p: string | null;
  a: string | null;
  token: string | null;
  agent: { name: string; phone: string } | null;
  prefill: { name: string; phone: string } | null;
  area: string;
  dashboardHref: string | null;
}) {
  const [step, setStep] = useState(0);
  const [address, setAddress] = useState("");
  const [menu, setMenu] = useState<BookingMenu | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [loadingMenu, setLoadingMenu] = useState(false);
  const [whereError, setWhereError] = useState<string | null>(null);
  const [packageKey, setPackageKey] = useState("photos");
  const [addOns, setAddOns] = useState<string[]>([]);
  const [flyerQuantity, setFlyerQuantity] = useState<number>(DEFAULT_FLYER_QUANTITY);
  const [dates, setDates] = useState<string[]>([]);
  const [flexible, setFlexible] = useState(false);
  const [time, setTime] = useState<PreferredTime>("any");
  const [whenError, setWhenError] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ address?: string; name?: string; phone?: string; email?: string }>({});
  const [done, setDone] = useState<Done | null>(null);
  // autoSwitch markets (2026-12-29 California): what they want, package-free; the cheapest package is derived.
  const [pick, setPick] = useState<BookingPick | null>(null);
  const [switchMsg, setSwitchMsg] = useState<{ key: string; text: string } | null>(null);
  const switchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const router = useRouter();

  const cardRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const headingRefs = useRef<(HTMLHeadingElement | null)[]>([]);
  const addressRef = useRef<HTMLInputElement>(null);
  const addressFinalRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const phoneRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const [height, setHeight] = useState<number | null>(null);

  // The viewport takes the active pane's height, so a short pane doesn't sit
  // on the tall calendar pane's empty space.
  useLayoutEffect(() => {
    const el = trackRef.current?.children[step] as HTMLElement | undefined;
    if (!el) return;
    const measure = () => setHeight(el.offsetHeight);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [step, done]);

  const pkg = menu?.packages.find((x) => x.key === packageKey) ?? menu?.packages[0] ?? null;
  const visibleAddOns = menu && pkg ? addOnsForPackage(menu, pkg.key) : [];
  const chosenAddOns = addOns.filter((k) => visibleAddOns.some((x) => x.key === k));
  const quote = menu && pkg ? quoteBooking(menu, pkg.key, chosenAddOns, flyerQuantity) : null;
  const upsell = menu && pkg ? upsellFor(menu, pkg.key, chosenAddOns, flyerQuantity) : null;
  const shownArea = menu?.area || area;
  const auto = menu?.autoSwitch === true && pick !== null;
  const dq = auto && menu && pick ? bestQuote(menu, pick) : null;

  const showSwitch = (key: string, text: string | null) => {
    if (switchTimer.current) clearTimeout(switchTimer.current);
    setSwitchMsg(text ? { key, text } : null);
    if (text) switchTimer.current = setTimeout(() => setSwitchMsg(null), 4000);
  };
  useEffect(() => () => {
    if (switchTimer.current) clearTimeout(switchTimer.current);
  }, []);

  const toggleAuto = (key: BookingAddOnKey, on: boolean) => {
    if (!menu || !pick) return;
    const after = togglePick(pick, key, on);
    showSwitch(key, switchNote(menu, pick, after));
    setPick(normalizePick(menu, after));
  };
  const choosePick = (key: string) => {
    if (!menu || !pick) return;
    showSwitch(key, null);
    setPick(normalizePick(menu, packagePick(menu, pick, key)));
  };

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const lastDay = new Date(today);
  lastDay.setDate(today.getDate() + BOOKING_CALENDAR_DAYS - 1);
  const timeOption = PREFERRED_TIMES.find((t) => t.key === time) ?? PREFERRED_TIMES[PREFERRED_TIMES.length - 1];

  useEffect(() => {
    if (!done) return;
    window.scrollTo({ top: 0, behavior: "smooth" });
  }, [done]);

  const go = (n: number) => {
    setStep(n);
    setWhereError(null);
    setWhenError(false);
    setFieldErrors({});
    setError(null);
    // Keep the card's top on screen after a long pane (packages, calendar).
    const top = cardRef.current?.getBoundingClientRect().top ?? 0;
    if (top < 0) window.scrollBy({ top: top - 72, behavior: "smooth" });
    setTimeout(() => {
      const target =
        n === 0 ? addressRef.current : n === 4 && !agent ? (nameRef.current?.value ? null : nameRef.current) : headingRefs.current[n];
      (target ?? headingRefs.current[n])?.focus({ preventScroll: true });
    }, 350);
  };

  const choosePackage = (key: string) => {
    const next = menu?.packages.find((x) => x.key === key);
    if (!next || !menu) return;
    setPackageKey(key);
    const allowed = new Set<string>(addOnsForPackage(menu, next.key).map((x) => x.key));
    setAddOns((cur) => cur.filter((k) => allowed.has(k)));
  };

  const fetchMenu = async () => {
    const typed = address.trim();
    if (typed.length < 4) {
      setWhereError("Enter the listing's address.");
      addressRef.current?.focus({ preventScroll: true });
      return;
    }
    if (menu && menuFor === typed) return go(1);
    setLoadingMenu(true);
    setWhereError(null);
    try {
      const q = new URLSearchParams({ address: typed });
      if (p) q.set("p", p);
      if (a) q.set("a", a);
      if (token) q.set("t", token);
      const res = await fetch(`/api/book/menu?${q}`);
      const data = (await res.json().catch(() => null)) as { ok: true; menu: BookingMenu } | { ok: false; error?: string } | null;
      if (!data || !data.ok) {
        setWhereError((data && !data.ok && data.error) || "We couldn't load prices for that address. Try again.");
        return;
      }
      const m = data.menu;
      setMenu(m);
      setMenuFor(typed);
      if (m.autoSwitch) {
        // Keep what they picked that this market offers, else start on the featured package.
        const has = new Set<string>(m.addOns.map((x) => x.key));
        const offered = new Set(offeredBookingServices(m.prices));
        const base = emptyPick(m);
        const next: BookingPick = pick
          ? {
              services: pick.services.filter((s) => s === "photos" || offered.has(s)),
              twilight: has.has("twilight") ? pick.twilight : 0,
              staging: has.has("staging") ? pick.staging : 0,
              flyers: has.has("flyers") ? pick.flyers : 0,
              socialKit: base.socialKit && pick.socialKit,
            }
          : packagePick(m, base, (m.packages.find((x) => x.featured) ?? m.packages[0])?.key ?? "photos");
        setPick(normalizePick(m, next));
        setSwitchMsg(null);
        go(1);
        return;
      }
      setPick(null);
      // Keep their pick when the new market sells it, else the featured one.
      const keep = m.packages.find((x) => x.key === packageKey);
      const start = keep ?? m.packages.find((x) => x.featured) ?? m.packages.find((x) => x.key === "photos") ?? m.packages[0];
      if (start) {
        setPackageKey(start.key);
        const allowed = new Set<string>(addOnsForPackage(m, start.key).map((x) => x.key));
        const defaults = m.addOns.filter((x) => x.defaultOn && allowed.has(x.key)).map((x) => x.key);
        setAddOns((cur) => [...new Set([...cur.filter((k) => allowed.has(k)), ...defaults])]);
      }
      go(1);
    } catch {
      setWhereError("We couldn't load prices for that address. Try again.");
    } finally {
      setLoadingMenu(false);
    }
  };

  /**
   * Reads the last step's inputs from the form itself, not React state: iOS
   * and Chrome autofill can fill a field without firing onChange (same reason
   * as the old /book form).
   */
  const submit = async (form: HTMLFormElement) => {
    if (submitting || !pkg) return;
    const autoBody =
      auto && dq && pick
        ? {
            packageKey: dq.packageKey,
            addOns: [
              ...pick.services.filter((s) => s !== "photos"),
              ...(pick.twilight > 0 ? ["twilight"] : []),
              ...(pick.staging > 0 ? ["staging"] : []),
              ...(pick.flyers > 0 ? ["flyers"] : []),
              ...(pick.socialKit ? ["socialKit"] : []),
            ],
            flyerQuantity: pick.flyers || DEFAULT_FLYER_QUANTITY,
            twilightCount: pick.twilight,
            stagingCount: pick.staging,
          }
        : null;
    const formData = new FormData(form);
    const value = (key: string) => String(formData.get(key) ?? "").trim();
    const typedAddress = agent ? address.trim() : value("address").slice(0, 300);
    const typedName = agent ? agent.name : value("name").slice(0, 120);
    const typedPhone = agent ? agent.phone : value("phone");
    const typedEmail = agent ? "" : value("email").slice(0, 200);
    const typedNotes = value("notes").slice(0, 1000);
    const phoneDigits = typedPhone.replace(/\D/g, "").replace(/^1(\d{10})$/, "$1");

    const next: typeof fieldErrors = {};
    if (!agent) {
      if (typedAddress.length < 4) next.address = "Enter the listing's address.";
      if (!typedName) next.name = "Enter your name.";
      if (phoneDigits.length !== 10) next.phone = "Enter a 10-digit mobile number.";
      if (typedEmail && !/^\S+@\S+\.\S+$/.test(typedEmail)) next.email = "That email doesn't look right.";
    }
    setFieldErrors(next);
    const firstBad = next.address ? addressFinalRef : next.name ? nameRef : next.phone ? phoneRef : next.email ? emailRef : null;
    if (firstBad) {
      firstBad.current?.focus({ preventScroll: true });
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/book", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          p,
          a,
          t: token,
          address: typedAddress,
          packageKey: pkg.key,
          addOns: chosenAddOns,
          dates: flexible ? [] : dates,
          flyerQuantity,
          ...autoBody,
          preferredTime: time,
          name: typedName,
          phone: typedPhone,
          email: typedEmail,
          notes: typedNotes,
          website: value("website"),
        }),
      });
      const data = (await res.json().catch(() => null)) as
        | { ok: true; firstName: string; items: { description: string; amount: number }[]; bookingId: string }
        | { ok: false; error?: string }
        | null;
      if (data && data.ok) {
        const days = dates.map((k) => chipLabel(k).replace(",", "")).join(", ");
        setDone({
          firstName: data.firstName,
          items: data.items ?? [],
          included: (dq ?? quote)?.included ?? [],
          bookingId: data.bookingId,
          address: typedAddress,
          when: flexible || dates.length === 0 ? "Flexible" : `${days} · ${timeOption.key === "any" ? "any time" : timeOption.label.toLowerCase()}`,
        });
        // The dashboard's sidebar is a persistent server layout: reload it so the new booking shows up.
        if (token) router.refresh();
        return;
      }
      const message = (data && !data.ok && data.error) || "Something went wrong. Please try again.";
      // Put the server's complaint under the field it belongs to.
      if (/address/i.test(message)) {
        if (agent) {
          go(0);
          setTimeout(() => setWhereError(message), 0);
        } else {
          setFieldErrors({ address: message });
          addressFinalRef.current?.focus({ preventScroll: true });
        }
      } else if (!agent && /name/i.test(message)) setFieldErrors({ name: message });
      else if (!agent && /phone/i.test(message)) setFieldErrors({ phone: message });
      else if (!agent && /email/i.test(message)) setFieldErrors({ email: message });
      else setError(message);
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  if (done) {
    const total = done.items.reduce((t, i) => t + i.amount, 0);
    const rows = [
      { label: "What", value: done.items.map((i) => i.description).join(", ") || pkg?.name || "" },
      { label: "Where", value: done.address },
      { label: "When", value: done.when },
      ...(done.included.length > 0 ? [{ label: "Free", value: done.included.map((i) => `${i.name} (${i.note})`).join(", ") }] : []),
      { label: "Price", value: money(total) },
    ];
    return (
      <div className="rounded-xl border bg-card p-5 shadow-sm sm:p-7">
        <div className="flex size-10 items-center justify-center rounded-lg border bg-muted/50">
          <CheckCircle2 className="size-5 text-emerald-600" />
        </div>
        <h2 className="mt-4 text-xl font-semibold tracking-tight">You&apos;re booked, {done.firstName}!</h2>
        <p className="mt-1 text-sm text-muted-foreground">We&apos;ll reach out to confirm the booking.</p>
        <dl className="mt-5 divide-y rounded-lg border">
          {rows.map((r) => (
            <div key={r.label} className="flex gap-4 px-3.5 py-3 text-sm">
              <dt className="w-14 shrink-0 text-muted-foreground">{r.label}</dt>
              <dd className="min-w-0 flex-1 font-medium break-words">{r.value}</dd>
            </div>
          ))}
        </dl>
        <Button asChild className="mt-6 h-11 w-full text-base">
          {dashboardHref ? (
            <Link href={`${dashboardHref}/${done.bookingId}`}>View your booking</Link>
          ) : (
            <Link href="/a/login">See your bookings</Link>
          )}
        </Button>
      </div>
    );
  }

  const pane = "w-full shrink-0 px-5 pt-4 pb-6 sm:px-7 sm:pb-7";
  const heading = (n: number, text: string) => (
    <h2
      ref={(el) => {
        headingRefs.current[n] = el;
      }}
      tabIndex={-1}
      className="text-lg font-semibold tracking-tight outline-none sm:text-xl"
    >
      {text}
    </h2>
  );
  const hint = "mt-1 text-sm text-muted-foreground";
  const primary = "mt-6 h-11 w-full text-base";
  const fieldError = (msg?: string) =>
    msg ? (
      <p className="text-sm text-destructive" role="alert">
        {msg}
      </p>
    ) : null;

  return (
    <div ref={cardRef} className="rounded-xl border bg-card shadow-sm">
      <div className="flex h-12 items-center justify-between px-5 pt-1 sm:px-7">
        <div>
          {step > 0 && (
            <button
              type="button"
              onClick={() => go(step - 1)}
              className="-ml-1 inline-flex items-center gap-1 rounded-md px-1 py-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
            >
              <ArrowLeft className="size-4" />
              Back
            </button>
          )}
        </div>
        <div className="flex items-center gap-1.5" aria-label={`Step ${step + 1} of ${STEPS}`}>
          {Array.from({ length: STEPS }).map((_, i) => (
            <span
              key={i}
              className={cn("h-1.5 rounded-full transition-all duration-300", i === step ? "w-4 bg-foreground" : i < step ? "w-1.5 bg-foreground/60" : "w-1.5 bg-border")}
            />
          ))}
          <span className="ml-1.5 text-xs text-muted-foreground tabular-nums">
            {step + 1} / {STEPS}
          </span>
        </div>
      </div>

      <div className={cn(auto ? "overflow-clip" : "overflow-hidden", "transition-[height] duration-300 ease-out")} style={height ? { height } : undefined}>
        <div ref={trackRef} className="flex items-start transition-transform duration-300 ease-out" style={{ transform: `translateX(-${step * 100}%)` }}>
          {/* 1: address */}
          <form
            className={pane}
            inert={step !== 0}
            onSubmit={(e) => {
              e.preventDefault();
              void fetchMenu();
            }}
          >
            {heading(0, "Where's the listing?")}
            <p className={hint}>We&apos;ll show prices for that area.</p>
            <div className="mt-5 space-y-2">
              <Label htmlFor="bf-address" className="sr-only">
                Listing address
              </Label>
              <Input
                id="bf-address"
                ref={addressRef}
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder="123 Main St, Portland"
                autoComplete="street-address"
                enterKeyHint="next"
                aria-invalid={whereError ? true : undefined}
                className="h-11 px-3"
              />
              {fieldError(whereError ?? undefined)}
            </div>
            <Button type="submit" disabled={loadingMenu} className={primary}>
              {loadingMenu ? <Loader2 className="size-4 animate-spin" /> : "Next"}
            </Button>
          </form>

          {/* 2: package */}
          {auto && menu && pick && dq ? (
            <div className={pane} inert={step !== 1}>
              {heading(1, "Pick a package")}
              {shownArea && <p className={hint}>Prices for {shownArea}</p>}
              <AutoPackages menu={menu} current={dq.packageKey} onPick={choosePick} />
              <Button type="button" onClick={() => go(2)} className={primary}>
                Next
              </Button>
            </div>
          ) : (
            <div className={pane} inert={step !== 1}>
              {heading(1, "Pick a package")}
              {shownArea && <p className={hint}>Prices for {shownArea}</p>}
              <div className="mt-5 space-y-2.5">
                {menu?.packages.map((x) => {
                  const on = pkg?.key === x.key;
                  const save = x.partsTotal - x.price;
                  return (
                    <button
                      key={x.key}
                      type="button"
                      aria-pressed={on}
                      onClick={() => choosePackage(x.key)}
                      className={cn(
                        "w-full rounded-lg border bg-background p-3.5 text-left transition-colors",
                        on ? "border-foreground ring-1 ring-foreground" : "hover:bg-accent/50",
                      )}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium">{x.name}</span>
                            {x.featured && (
                              <span className="rounded-full bg-foreground px-2 py-0.5 text-[11px] font-medium text-background">Most booked</span>
                            )}
                          </div>
                          {x.tagline && <p className="mt-0.5 text-sm text-muted-foreground">{x.tagline}</p>}
                        </div>
                        <div className="shrink-0 text-right">
                          <div className="font-semibold tabular-nums">{money(x.price)}</div>
                          {save > 0 && <div className="text-xs font-medium text-emerald-700">Save {money(save)}</div>}
                        </div>
                      </div>
                      <div className="mt-2.5 flex flex-wrap gap-1">
                        {x.includes.map((s) => (
                          <span key={s} className="rounded-md border bg-muted/50 px-1.5 py-0.5 text-xs text-muted-foreground">
                            {serviceLabel(s)}
                          </span>
                        ))}
                      </div>
                    </button>
                  );
                })}
              </div>
              {menu && menu.notes.length > 0 && (
                <ul className="mt-4 space-y-1 text-xs text-muted-foreground">
                  {menu.notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              )}
              <Button type="button" onClick={() => go(2)} className={primary}>
                Next
              </Button>
            </div>
          )}

          {/* 3: add-ons */}
          {auto && menu && pick && dq ? (
            <div className={pane} inert={step !== 2}>
              <AutoAddOns
                menu={menu}
                pick={pick}
                quote={dq}
                note={switchMsg}
                heading={heading(2, "Add anything?")}
                onToggle={toggleAuto}
                onPackage={choosePick}
                onPick={setPick}
              />
              <div className="mt-6 grid grid-cols-[auto_1fr] gap-2">
                <Button type="button" variant="ghost" className="h-11 px-4 text-base text-muted-foreground" onClick={() => go(3)}>
                  Skip
                </Button>
                <Button type="button" className="h-11 text-base" onClick={() => go(3)}>
                  Next
                </Button>
              </div>
            </div>
          ) : (
            <div className={pane} inert={step !== 2}>
              {heading(2, "Add anything?")}
              <p className={hint}>Optional. You can always add more later.</p>
              {upsell && (
                <div className="mt-5 flex flex-col gap-3 rounded-lg border border-dashed bg-muted/40 p-3.5 sm:flex-row sm:items-center sm:justify-between">
                  <p className="text-sm">
                    {upsell.extra > 0 ? (
                      <>
                        Upgrade to <span className="font-medium">{upsell.name}</span> for +{money(upsell.extra)}.{" "}
                        <span className="text-muted-foreground">Adds {upsell.adds.join(", ")}.</span>
                      </>
                    ) : (
                      <>
                        Switch to <span className="font-medium">{upsell.name}</span> and save {money(-upsell.extra)}.
                        {upsell.adds.length > 0 && (
                          <span className="text-muted-foreground"> Adds {upsell.adds.join(", ")}.</span>
                        )}
                      </>
                    )}
                  </p>
                  <Button type="button" variant="outline" size="sm" className="h-8 shrink-0" onClick={() => choosePackage(upsell.packageKey)}>
                    Switch
                  </Button>
                </div>
              )}
              <div className="mt-4 space-y-2">
                {visibleAddOns.length === 0 && (
                  <p className="rounded-lg border bg-muted/30 p-3.5 text-sm text-muted-foreground">Your package already has everything we offer here.</p>
                )}
                {visibleAddOns.map((x) => {
                  const on = chosenAddOns.includes(x.key);
                  const qtys = x.key === "flyers" ? (x.quantities ?? []) : [];
                  const amount = menu && pkg ? addOnPriceFor(menu, pkg.key, x.key, flyerQuantity) : x.price;
                  const fromAmount = menu && pkg ? addOnPriceFor(menu, pkg.key, x.key, DEFAULT_FLYER_QUANTITY) : x.price;
                  const price =
                    x.free || x.key === "socialKit"
                      ? "Free"
                      : x.key === "flyers"
                        ? on
                          ? `+${money(amount)}`
                          : `from ${money(fromAmount)}`
                        : x.unit
                          ? `+${money(amount)} ${x.unit}`
                          : `+${money(amount)}`;
                  return (
                    <div
                      key={x.key}
                      className={cn(
                        "rounded-lg border bg-background transition-colors",
                        on ? "border-foreground/40 bg-accent/40" : "hover:bg-accent/50",
                      )}
                    >
                      <label className="flex cursor-pointer items-center gap-3 p-3.5">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-medium">{x.name}</span>
                            {x.popular && <span className="rounded-full border px-1.5 py-px text-[10px] font-medium text-muted-foreground">Popular</span>}
                          </div>
                          {x.note && <p className="mt-0.5 text-xs text-muted-foreground">{x.note}</p>}
                        </div>
                        <span className={cn("text-sm whitespace-nowrap tabular-nums", price === "Free" ? "font-medium text-emerald-700" : "text-muted-foreground")}>{price}</span>
                        <Switch
                          checked={on}
                          onCheckedChange={(v) => setAddOns((cur) => (v ? [...cur.filter((k) => k !== x.key), x.key] : cur.filter((k) => k !== x.key)))}
                        />
                      </label>
                      {on && qtys.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5 px-3.5 pb-3.5" role="group" aria-label="How many flyers">
                          {qtys.map((t) => (
                            <button
                              key={t.quantity}
                              type="button"
                              aria-pressed={flyerQuantity === t.quantity}
                              onClick={() => setFlyerQuantity(t.quantity)}
                              className={cn(
                                "rounded-md border px-2.5 py-1 text-xs tabular-nums transition-colors",
                                flyerQuantity === t.quantity ? "border-foreground bg-foreground text-background" : "bg-background hover:bg-accent/50",
                              )}
                            >
                              {t.quantity} · {money(t.price)}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              <div className="mt-6 grid grid-cols-[auto_1fr] gap-2">
                <Button type="button" variant="ghost" className="h-11 px-4 text-base text-muted-foreground" onClick={() => go(3)}>
                  Skip
                </Button>
                <Button type="button" className="h-11 text-base" onClick={() => go(3)}>
                  Next
                </Button>
              </div>
            </div>
          )}

          {/* 4: when */}
          <div className={pane} inert={step !== 3}>
            {heading(3, "When works?")}
            <p className={hint}>Pick a few days that work. We&apos;ll confirm one.</p>
            <div className={cn("mt-4 flex justify-center rounded-lg border transition-opacity", flexible && "opacity-50")}>
              <Calendar
                mode="multiple"
                selected={flexible ? [] : dates.map(fromKey)}
                onSelect={(picked) => {
                  const next = [...new Set((picked ?? []).map(dayKey))].sort();
                  setDates(next);
                  if (next.length > 0) {
                    setFlexible(false);
                    setWhenError(false);
                  }
                }}
                defaultMonth={today}
                startMonth={today}
                endMonth={lastDay}
                disabled={[{ before: today }, { after: lastDay }]}
                className="[--cell-size:--spacing(10)] sm:[--cell-size:--spacing(9)]"
              />
            </div>
            {!flexible && dates.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {dates.map((k) => (
                  <span key={k} className="inline-flex items-center gap-1 rounded-md border bg-muted/50 py-0.5 pr-1 pl-2 text-xs font-medium">
                    {chipLabel(k)}
                    <button
                      type="button"
                      aria-label={`Remove ${chipLabel(k)}`}
                      onClick={() => setDates((cur) => cur.filter((d) => d !== k))}
                      className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <X className="size-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
            <label className="mt-3 flex cursor-pointer items-center justify-between gap-3 rounded-lg border px-3.5 py-3">
              <span className="text-sm font-medium">Flexible on the date</span>
              <Switch
                checked={flexible}
                onCheckedChange={(v) => {
                  setFlexible(v);
                  if (v) {
                    setDates([]);
                    setWhenError(false);
                  }
                }}
              />
            </label>
            <p className="mt-5 text-sm font-medium">Time of day</p>
            <div className="mt-2 grid grid-cols-2 gap-2">
              {PREFERRED_TIMES.map((t) => {
                const on = time === t.key;
                return (
                  <button
                    key={t.key}
                    type="button"
                    aria-pressed={on}
                    onClick={() => setTime(t.key)}
                    className={cn(
                      "rounded-lg border px-3 py-2.5 text-left transition-colors",
                      on ? "border-foreground ring-1 ring-foreground" : "hover:bg-accent/50",
                    )}
                  >
                    <div className="text-sm font-medium">{t.label}</div>
                    <div className="text-xs text-muted-foreground">{t.hint}</div>
                  </button>
                );
              })}
            </div>
            {whenError && (
              <p className="mt-3 text-sm text-destructive" role="alert">
                Pick a day, or turn on flexible.
              </p>
            )}
            <Button
              type="button"
              className={primary}
              onClick={() => {
                if (dates.length === 0 && !flexible) return setWhenError(true);
                go(4);
              }}
            >
              Next
            </Button>
          </div>

          {/* 5: your info */}
          <form
            className={cn(pane, "relative")}
            inert={step !== 4}
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void submit(e.currentTarget);
            }}
          >
            {heading(4, agent ? "Anything else?" : "Your info")}
            {agent ? (
              <p className={hint}>
                Booking as <span className="font-medium text-foreground">{agent.name}</span>
              </p>
            ) : (
              <p className={hint}>So we can confirm with you.</p>
            )}
            <div className="mt-5 space-y-4">
              {!agent && (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="bf-name">Name</Label>
                    <Input
                      id="bf-name"
                      ref={nameRef}
                      name="name"
                      defaultValue={prefill?.name ?? ""}
                      autoComplete="name"
                      enterKeyHint="next"
                      aria-invalid={fieldErrors.name ? true : undefined}
                      className="h-11 px-3"
                    />
                    {fieldError(fieldErrors.name)}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="bf-phone">Mobile phone</Label>
                    <Input
                      id="bf-phone"
                      ref={phoneRef}
                      name="phone"
                      type="tel"
                      inputMode="tel"
                      defaultValue={prefill?.phone ?? ""}
                      autoComplete="tel"
                      enterKeyHint="next"
                      aria-invalid={fieldErrors.phone ? true : undefined}
                      className="h-11 px-3"
                    />
                    {fieldError(fieldErrors.phone)}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="bf-email">
                      Email <span className="font-normal text-muted-foreground">(optional)</span>
                    </Label>
                    <Input
                      id="bf-email"
                      ref={emailRef}
                      name="email"
                      type="email"
                      inputMode="email"
                      autoComplete="email"
                      enterKeyHint="next"
                      aria-invalid={fieldErrors.email ? true : undefined}
                      className="h-11 px-3"
                    />
                    {fieldError(fieldErrors.email)}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="bf-address-final">Listing address</Label>
                    <Input
                      id="bf-address-final"
                      ref={addressFinalRef}
                      name="address"
                      value={address}
                      onChange={(e) => setAddress(e.target.value)}
                      autoComplete="street-address"
                      aria-invalid={fieldErrors.address ? true : undefined}
                      className="h-11 px-3"
                    />
                    {fieldError(fieldErrors.address)}
                  </div>
                </>
              )}
              <div className="space-y-1.5">
                <Label htmlFor="bf-notes">
                  Notes <span className="font-normal text-muted-foreground">(optional)</span>
                </Label>
                <Textarea id="bf-notes" name="notes" rows={3} placeholder="Gate code, lockbox, anything we should know" className="text-base md:text-sm" />
              </div>
              <input
                type="text"
                name="website"
                tabIndex={-1}
                aria-hidden="true"
                autoComplete="off"
                defaultValue=""
                className="absolute -left-[9999px] h-px w-px opacity-0"
              />
            </div>
            <Button type="submit" disabled={submitting} className={primary}>
              {submitting ? <Loader2 className="size-4 animate-spin" /> : "Book shoot"}
            </Button>
            {error && (
              <p className="mt-3 text-center text-sm text-destructive" role="alert">
                {error}
              </p>
            )}
          </form>
        </div>
      </div>

      {auto && dq && pick && menu && step >= 1 ? (
        <AutoPriceBar menu={menu} pick={pick} quote={dq} />
      ) : quote && step >= 1 && (
        <details className="group sticky bottom-0 rounded-b-xl border-t bg-background/95 backdrop-blur supports-backdrop-filter:bg-background/80">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-7 [&::-webkit-details-marker]:hidden">
            <span className="min-w-0 truncate text-sm text-muted-foreground">
              {quote.lines.map((l) => l.description).join(" + ")}
            </span>
            <span className="flex shrink-0 items-center gap-2 text-sm font-semibold tabular-nums">
              {money(quote.total)}
              <span className="text-xs font-normal text-muted-foreground group-open:hidden">Details</span>
              <span className="hidden text-xs font-normal text-muted-foreground group-open:inline">Hide</span>
            </span>
          </summary>
          <ul className="space-y-1.5 px-5 pb-4 text-sm sm:px-7">
            {quote.lines.map((l, i) => (
              <Fragment key={i}>
                <li className="flex justify-between gap-3">
                  <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                    <Check className="size-3.5 shrink-0" />
                    <span className="truncate">{l.description}</span>
                  </span>
                  <span className="tabular-nums">{money(l.amount)}</span>
                </li>
                {i === 0 &&
                  quote.included.map((x) => (
                    <li key={x.name} className="flex justify-between gap-3">
                      <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                        <Check className="size-3.5 shrink-0" />
                        <span className="truncate">{x.name}</span>
                      </span>
                      <span className="text-emerald-700">Free</span>
                    </li>
                  ))}
              </Fragment>
            ))}
            {quote.lines.length === 0 &&
              quote.included.map((x) => (
                <li key={x.name} className="flex justify-between gap-3">
                  <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                    <Check className="size-3.5 shrink-0" />
                    <span className="truncate">{x.name}</span>
                  </span>
                  <span className="text-emerald-700">Free</span>
                </li>
              ))}
            <li className="flex justify-between gap-3 border-t pt-1.5 font-medium">
              <span>Total</span>
              <span className="tabular-nums">{money(quote.total)}</span>
            </li>
          </ul>
        </details>
      )}
    </div>
  );
}

/* ---------- autoSwitch markets (2026-12-29 California): derived pricing ---------- */

type DQ = ReturnType<typeof bestQuote>;

/** Pane 2: the packages as a comparison table (same checklist rows on every card). */
function AutoPackages({ menu, current, onPick }: { menu: BookingMenu; current: string; onPick: (key: string) => void }) {
  const rows = packageChecklist(menu);
  return (
    <>
      <div className="mt-5 space-y-2.5">
        {menu.packages.map((x) => {
          const on = current === x.key;
          const save = x.partsTotal - x.price;
          return (
            <button
              key={x.key}
              type="button"
              aria-pressed={on}
              onClick={() => onPick(x.key)}
              className={cn(
                "w-full rounded-lg border bg-background p-3.5 text-left transition-colors",
                on ? "border-foreground ring-1 ring-foreground" : "hover:bg-accent/50",
              )}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{x.name}</span>
                    {x.featured && (
                      <span className="rounded-full bg-foreground px-2 py-0.5 text-[11px] font-medium text-background">Best value</span>
                    )}
                  </div>
                  {x.tagline && <p className="mt-0.5 text-sm text-muted-foreground">{x.tagline}</p>}
                </div>
                <div className="shrink-0 text-right">
                  <div className="font-semibold tabular-nums">{money(x.price)}</div>
                  {save > 0 && <div className="text-xs font-medium text-emerald-700">Save {money(save)}</div>}
                </div>
              </div>
              <ul className="mt-2.5 space-y-1 text-sm">
                {rows.map((s) => {
                  const has = x.includes.includes(s);
                  return (
                    <Fragment key={s}>
                      <li className={cn("flex items-center gap-2", has ? "text-foreground" : "text-muted-foreground/60 line-through")}>
                        {has ? <Check className="size-3.5 shrink-0 text-emerald-600" /> : <span className="w-3.5 shrink-0 text-center no-underline">–</span>}
                        {serviceLabel(s)}
                      </li>
                      {s === "photos" && (
                        <li className="flex items-center gap-2 text-foreground">
                          <Check className="size-3.5 shrink-0 text-emerald-600" />
                          Social kit
                          <span className="text-xs font-medium text-emerald-700">Free</span>
                        </li>
                      )}
                    </Fragment>
                  );
                })}
                {!rows.includes("photos") && (
                  <li className="flex items-center gap-2 text-foreground">
                    <Check className="size-3.5 shrink-0 text-emerald-600" />
                    Social kit
                    <span className="text-xs font-medium text-emerald-700">Free</span>
                  </li>
                )}
              </ul>
            </button>
          );
        })}
      </div>
      <p className="mt-4 text-sm text-muted-foreground">Add anything on the next step. We&apos;ll always bill the lowest price for what you pick.</p>
    </>
  );
}

/** Pane 3: the strip, the social kit, the flyers nudge and the fixed add-on rows with live deltas. */
function AutoAddOns({
  menu,
  pick,
  quote,
  note,
  heading,
  onToggle,
  onPackage,
  onPick,
}: {
  menu: BookingMenu;
  pick: BookingPick;
  quote: DQ;
  note: { key: string; text: string } | null;
  heading: React.ReactNode;
  onToggle: (key: BookingAddOnKey, on: boolean) => void;
  onPackage: (key: string) => void;
  onPick: (pick: BookingPick) => void;
}) {
  const strip = packageStrip(menu, quote);
  const rows = addOnRows(menu, pick);
  const byKey = new Map(menu.addOns.map((a) => [a.key, a]));
  const flyers = byKey.get("flyers");
  const social = byKey.get("socialKit");
  const main = rows.filter((r) => byKey.get(r.key)?.group !== "more");
  const more = rows.filter((r) => byKey.get(r.key)?.group === "more");

  const priceText = (r: AddOnRow, x: BookingAddOnOption): string => {
    if (r.on) {
      if (x.key === "twilight") return `+${money(x.price * pick.twilight)}`;
      if (x.key === "staging") return `+${money(x.price * pick.staging)}`;
      return `+${money(addOnPriceFor(menu, quote.packageKey, x.key, pick.flyers || DEFAULT_FLYER_QUANTITY))}`;
    }
    if (x.perImage) return `+${money(x.price)} per image`;
    const base = `+${money(r.delta)}`;
    if (!r.switchesTo || x.group === "more") return base;
    if (r.completes) return `${base} · completes ${r.switchesTo}`;
    return r.adds.length ? `${base} · ${r.switchesTo}, ${r.adds.join(", ")} included` : `${base} · ${r.switchesTo}`;
  };

  const row = (r: AddOnRow) => {
    const x = byKey.get(r.key);
    if (!x) return null;
    const quiet = x.group === "more";
    const count = x.key === "twilight" ? pick.twilight : x.key === "staging" ? pick.staging : 0;
    return (
      <div key={r.key} className={cn("rounded-lg border bg-background transition-colors", r.on ? "border-foreground/40 bg-accent/40" : "hover:bg-accent/50")}>
        <label className={cn("flex min-h-14 items-center gap-3 p-3.5", r.locked ? "cursor-default" : "cursor-pointer")}>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">{x.name}</span>
              {x.popular && !quiet && <span className="rounded-full border px-1.5 py-px text-[10px] font-medium text-muted-foreground">Popular</span>}
            </div>
            {x.note && <p className="mt-0.5 text-xs text-muted-foreground">{x.note}</p>}
            {r.locked && <p className="mt-0.5 text-xs text-muted-foreground">Included. Removing it wouldn&apos;t lower your price</p>}
          </div>
          {r.included ? (
            <span
              className="shrink-0 rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"
              title={!r.locked && r.delta < 0 ? `−${money(-r.delta)}` : undefined}
            >
              Included
            </span>
          ) : (
            <span className="max-w-[55%] text-right text-sm text-muted-foreground tabular-nums">{priceText(r, x)}</span>
          )}
          <Switch checked={r.on} disabled={r.locked} onCheckedChange={(v) => onToggle(r.key, v)} />
        </label>
        {r.on && x.perImage && (
          <div className="flex flex-wrap items-center gap-1.5 px-3.5 pb-3.5" role="group" aria-label={`How many images of ${x.name.toLowerCase()}`}>
            {PER_IMAGE_COUNTS.map((n) => (
              <button
                key={n}
                type="button"
                aria-pressed={count === n}
                onClick={() => onPick({ ...pick, [x.key]: n })}
                className={cn(
                  "min-w-9 rounded-md border px-2.5 py-1 text-xs tabular-nums transition-colors",
                  count === n ? "border-foreground bg-foreground text-background" : "bg-background hover:bg-accent/50",
                )}
              >
                {n}
              </button>
            ))}
            <span className="ml-1 text-xs text-muted-foreground">{count === 1 ? "image" : "images"}</span>
          </div>
        )}
        {r.on && x.key === "flyers" && (x.quantities ?? []).length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 px-3.5 pb-3.5" role="group" aria-label="How many flyers">
            {(x.quantities ?? []).map((t) => (
              <button
                key={t.quantity}
                type="button"
                aria-pressed={pick.flyers === t.quantity}
                onClick={() => onPick({ ...pick, flyers: t.quantity })}
                className={cn(
                  "rounded-md border px-2.5 py-1 text-xs tabular-nums transition-colors",
                  pick.flyers === t.quantity ? "border-foreground bg-foreground text-background" : "bg-background hover:bg-accent/50",
                )}
              >
                {t.quantity} · {money(t.price)}
              </button>
            ))}
          </div>
        )}
        {note?.key === r.key && (
          <p className="px-3.5 pb-3 text-xs font-medium text-emerald-700 animate-in fade-in" aria-hidden="true">
            {note.text}
          </p>
        )}
      </div>
    );
  };

  return (
    <>
      <div className="sticky top-0 z-10 -mx-5 bg-card/95 px-5 pt-1 pb-3 backdrop-blur sm:-mx-7 sm:px-7">
        {heading}
        <div className="mt-2 flex items-center gap-2">
          <div className="flex h-9 min-w-0 flex-1 rounded-lg border bg-muted/40 p-0.5" role="group" aria-label="Package">
            {strip.segments.map((g) => (
              <button
                key={g.key}
                type="button"
                aria-pressed={g.current}
                onClick={() => onPackage(g.key)}
                className={cn(
                  "min-w-0 flex-1 truncate rounded-md px-2 text-xs font-medium transition-colors duration-300",
                  g.current ? "bg-foreground text-background shadow-sm" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {g.name}
              </button>
            ))}
          </div>
          {strip.extra && <span className="shrink-0 text-xs text-muted-foreground">{strip.extra}</span>}
        </div>
      </div>
      <p className="sr-only" aria-live="polite">
        {note?.text ?? ""}
      </p>

      {social && (
        <label className="mt-3 flex min-h-14 cursor-pointer items-center gap-3 rounded-lg border bg-background p-3.5">
          <Check className="size-4 shrink-0 text-emerald-600" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">Social kit</span>
              <span className="text-xs font-medium text-emerald-700">Free with every package</span>
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">{social.note}</p>
          </div>
          <span className="text-sm font-medium whitespace-nowrap text-emerald-700">Free</span>
          <Switch checked={pick.socialKit} onCheckedChange={(v) => onPick({ ...pick, socialKit: v })} />
        </label>
      )}

      {flyers && pick.flyers === 0 && (
        <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-dashed bg-muted/40 p-3.5">
          <p className="text-sm">
            Open house coming up? <span className="text-muted-foreground">100 printed flyers, designed and printed, {money(flyers.price)}</span>
          </p>
          <Button type="button" variant="outline" size="sm" className="h-8 shrink-0" onClick={() => onToggle("flyers", true)}>
            Add
          </Button>
        </div>
      )}

      {main.length > 0 && (
        <>
          <p className="mt-5 text-xs font-medium tracking-wide text-muted-foreground uppercase">Most listings add</p>
          <div className="mt-2 space-y-2">{main.map(row)}</div>
        </>
      )}
      {more.length > 0 && (
        <>
          <p className="mt-5 text-xs font-medium tracking-wide text-muted-foreground uppercase">Also available</p>
          <div className="mt-2 space-y-2">{more.map(row)}</div>
        </>
      )}
    </>
  );
}

/** The sticky price bar: package + extras and total (with the savings chip), details on open. */
function AutoPriceBar({ menu, pick, quote }: { menu: BookingMenu; pick: BookingPick; quote: DQ }) {
  const extras = [
    ...(pick.flyers > 0 ? [`flyers (${pick.flyers})`] : []),
    ...(pick.twilight > 0 ? [`twilight (${pick.twilight})`] : []),
    ...(pick.staging > 0 ? [`staging (${pick.staging})`] : []),
  ];
  const summary = [quote.packageName, ...extras].join(" + ");
  return (
    <details className="group sticky bottom-0 rounded-b-xl border-t bg-background/95 backdrop-blur supports-backdrop-filter:bg-background/80">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-7 [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 truncate text-sm text-muted-foreground">{summary}</span>
        <span className="flex shrink-0 items-center gap-2 text-sm font-semibold tabular-nums">
          {quote.savings > 0 && (
            <span
              key={quote.savings}
              className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700 animate-in fade-in zoom-in-95 duration-500 dark:bg-emerald-950 dark:text-emerald-300"
            >
              You save {money(quote.savings)}
            </span>
          )}
          {money(quote.total)}
          <span className="text-xs font-normal text-muted-foreground group-open:hidden">Details</span>
          <span className="hidden text-xs font-normal text-muted-foreground group-open:inline">Hide</span>
        </span>
      </summary>
      <ul className="space-y-1.5 px-5 pb-4 text-sm sm:px-7">
        {quote.lines.map((l, i) => (
          <Fragment key={i}>
            <li className="flex justify-between gap-3">
              <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                <Check className="size-3.5 shrink-0" />
                <span className="truncate">{l.description}</span>
              </span>
              <span className="tabular-nums">{money(l.amount)}</span>
            </li>
            {i === 0 &&
              quote.included.map((x) => (
                <li key={x.name} className="flex justify-between gap-3">
                  <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                    <Check className="size-3.5 shrink-0" />
                    <span className="truncate">{x.name}</span>
                  </span>
                  <span className="text-emerald-700">Free</span>
                </li>
              ))}
          </Fragment>
        ))}
        {quote.lines.length === 0 &&
          quote.included.map((x) => (
            <li key={x.name} className="flex justify-between gap-3">
              <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                <Check className="size-3.5 shrink-0" />
                <span className="truncate">{x.name}</span>
              </span>
              <span className="text-emerald-700">Free</span>
            </li>
          ))}
        {quote.savings > 0 && (
          <li className="flex justify-between gap-3 pl-5 text-xs text-muted-foreground">
            <span>Package savings vs. à la carte</span>
            <span className="tabular-nums">−{money(quote.savings)}</span>
          </li>
        )}
        <li className="flex justify-between gap-3 border-t pt-1.5 font-medium">
          <span>Total</span>
          <span className="tabular-nums">{money(quote.total)}</span>
        </li>
        {menu.notes.length > 0 && (
          <li className="space-y-0.5 pt-1 text-xs text-muted-foreground">
            {menu.notes.map((n) => (
              <p key={n}>{n}</p>
            ))}
          </li>
        )}
      </ul>
    </details>
  );
}

/** The copy above the card on both booking pages. */
export function BookHeader() {
  return (
    <div className="mb-5 space-y-1">
      <h1 className="text-xl font-semibold tracking-tight md:text-2xl">Book a shoot</h1>
      <p className="text-sm text-muted-foreground">Pick a package and a few days. We&apos;ll reach out to confirm the booking.</p>
    </div>
  );
}
