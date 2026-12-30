"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { ArrowDown, ArrowUp, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { MARKET_STATUSES, MARKET_STATUS_LABELS, type MarketStatus } from "@/lib/markets";
import type { MarketSubRegion } from "@/db/schema";
import { cn } from "@/lib/utils";
import type { PortfolioPrices } from "@/lib/portfolioPrices";
import {
  ADD_ON_CONFIG_KEYS,
  MENU_SERVICES,
  SERVICE_LABELS,
  SERVICE_SHORT_LABELS,
  TWILIGHT_NAME,
  offersService,
  resolveMenu,
  type AddOnConfigKey,
  type AddOnEmphasis,
  type MenuService,
  type PricingMenu,
} from "@/lib/pricingMenu";
import { resetMarketPrice, updateLine, updateMarketDetail, updateMarketPricingMenu, type LinePatch, type MarketPatch } from "../actions";
import type { EffectivePrice, LineRow, MarketRecord, PricingTemplateRow } from "../data";
import { Field, PRICE_FIELDS, PRICE_HINT } from "../fields";
import { StatusBadge, dollars, num } from "../parts";

type Result = Promise<{ error?: string }>;

// ---------------------------------------------------------------------------
// Shared bits

export function Section({ title, action, children }: { title: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-medium text-foreground">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function Rows({ children }: { children: React.ReactNode }) {
  return <dl className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-1 text-sm">{children}</dl>;
}

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  const empty = v == null || v === "" || (Array.isArray(v) && v.length === 0);
  return (
    <>
      <dt className="text-muted-foreground">{k}</dt>
      <dd className="min-w-0 break-words">{empty ? <span className="text-muted-foreground">–</span> : v}</dd>
    </>
  );
}

/** An Edit button + dialog; `save` returns an error or nothing, then the page refreshes. */
function EditDialog({
  title,
  onOpen,
  save,
  children,
  wide,
}: {
  title: string;
  onOpen: () => void;
  save: () => Result;
  children: React.ReactNode;
  wide?: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [isPending, startTransition] = useTransition();
  const submit = () =>
    startTransition(async () => {
      const result = await save();
      if (result.error) {
        toast.error(result.error);
        return;
      }
      toast.success("Saved");
      setOpen(false);
      router.refresh();
    });
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) onOpen();
        setOpen(next);
      }}
    >
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          onOpen();
          setOpen(true);
        }}
      >
        <Pencil /> Edit
      </Button>
      <DialogContent className={cn("max-h-[90dvh] overflow-y-auto", wide ? "sm:max-w-2xl" : "sm:max-w-lg")}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {children}
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)} disabled={isPending}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={isPending}>
            {isPending ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const save = (key: string, patch: MarketPatch) => updateMarketDetail(key, patch);
const list = (s: string) => s.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
const str = (v: number | null | undefined) => (v == null ? "" : String(v));
const dateOnly = (iso: string | null) => (iso ? iso.slice(0, 10) : "");
const fmtDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : null;
const fmtDateTime = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : null;

/** "town: text" per line ⇄ a record. */
function linesToRecord(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const i = raw.indexOf(":");
    if (i <= 0) continue;
    out[raw.slice(0, i).trim().toLowerCase()] = raw.slice(i + 1).trim();
  }
  return out;
}
const recordToLines = (r: Record<string, string>) => Object.entries(r).map(([k, v]) => `${k}: ${v}`).join("\n");

// ---------------------------------------------------------------------------
// Header

export function HeaderSection({ market: m }: { market: MarketRecord }) {
  const init = () => ({
    label: m.label,
    status: m.status,
    state: m.state,
    states: m.states.join(", "),
    timeZone: m.timeZone,
    baseName: m.base?.name ?? "",
    baseLat: str(m.base?.lat),
    baseLng: str(m.base?.lng),
    radius: str(m.pointArea?.radiusMiles),
    launchedAt: dateOnly(m.launchedAt),
    notes: m.notes ?? "",
  });
  const [f, setF] = useState(init);
  const set = (k: keyof ReturnType<typeof init>, v: string) => setF((p) => ({ ...p, [k]: v }));

  return (
    <header className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div className="flex items-center gap-3 flex-wrap">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">{m.label}</h1>
          <StatusBadge status={m.status as MarketStatus} />
          <code className="text-xs text-muted-foreground">{m.key}</code>
          <span className="text-xs text-muted-foreground">{m.kind}</span>
        </div>
        <EditDialog
          title={`Edit ${m.label}`}
          onOpen={() => setF(init())}
          save={() => {
            const lat = num(f.baseLat);
            const lng = num(f.baseLng);
            if (f.baseName.trim() && (lat == null || lng == null)) {
              return Promise.resolve({ error: "Give the base town's latitude and longitude" });
            }
            return save(m.key, {
              label: f.label,
              status: f.status as MarketStatus,
              state: f.state,
              states: list(f.states),
              timeZone: f.timeZone,
              base: f.baseName.trim() ? { name: f.baseName.trim(), lat: lat!, lng: lng! } : null,
              radiusMiles: num(f.radius) ?? null,
              launchedAt: f.launchedAt ? new Date(`${f.launchedAt}T12:00:00Z`).toISOString() : null,
              notes: f.notes,
            });
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Label">
              <Input value={f.label} onChange={(e) => set("label", e.target.value)} />
            </Field>
            <Field label="Status">
              <Select value={f.status} onValueChange={(v) => set("status", v)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MARKET_STATUSES.map((s) => (
                    <SelectItem key={s} value={s}>
                      {MARKET_STATUS_LABELS[s]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="State">
              <Input value={f.state} maxLength={2} onChange={(e) => set("state", e.target.value.toUpperCase())} />
            </Field>
            <Field label="Other states">
              <Input value={f.states} onChange={(e) => set("states", e.target.value.toUpperCase())} placeholder="WA" />
            </Field>
            <Field label="Time zone" className="sm:col-span-2">
              <Input value={f.timeZone} onChange={(e) => set("timeZone", e.target.value)} />
            </Field>
            <Field label="Base town">
              <Input value={f.baseName} onChange={(e) => set("baseName", e.target.value)} />
            </Field>
            <Field label="Radius (miles)">
              <Input inputMode="decimal" value={f.radius} onChange={(e) => set("radius", e.target.value)} />
            </Field>
            <Field label="Base lat">
              <Input inputMode="decimal" value={f.baseLat} onChange={(e) => set("baseLat", e.target.value)} />
            </Field>
            <Field label="Base lng">
              <Input inputMode="decimal" value={f.baseLng} onChange={(e) => set("baseLng", e.target.value)} />
            </Field>
            <Field label="Launched">
              <Input type="date" value={f.launchedAt} onChange={(e) => set("launchedAt", e.target.value)} />
            </Field>
            <Field label="Notes" className="sm:col-span-2">
              <Textarea rows={3} value={f.notes} onChange={(e) => set("notes", e.target.value)} />
            </Field>
          </div>
        </EditDialog>
      </div>
      <Card className="p-4">
        <Rows>
          <Row k="State" v={[m.state, ...m.states].join(", ")} />
          <Row k="Time zone" v={m.timeZone} />
          <Row
            k="Base"
            v={m.base ? `${m.base.name} (${m.base.lat.toFixed(4)}, ${m.base.lng.toFixed(4)})` : null}
          />
          <Row k="Radius" v={m.pointArea ? `${m.pointArea.radiusMiles} mi` : null} />
          <Row k="Launched" v={fmtDate(m.launchedAt)} />
          {m.killedAt && <Row k="Killed" v={fmtDate(m.killedAt)} />}
          <Row k="Notes" v={m.notes ? <span className="whitespace-pre-wrap">{m.notes}</span> : null} />
        </Rows>
      </Card>
    </header>
  );
}

// ---------------------------------------------------------------------------
// Area

function subRegionsToText(r: MarketSubRegion[]): string {
  return r.map((s) => [s.name, s.towns.join(", "), s.areaPhrase ?? ""].join(" | ").replace(/ \| $/, "")).join("\n");
}
function textToSubRegions(text: string): MarketSubRegion[] {
  return text
    .split("\n")
    .map((l) => l.split("|").map((x) => x.trim()))
    .filter(([name]) => name)
    .map(([name, towns, phrase]) => ({ name, towns: list(towns ?? ""), ...(phrase ? { areaPhrase: phrase } : {}) }));
}
function citiesToText(c: Record<string, [number, number]>): string {
  return Object.entries(c)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([t, [lat, lng]]) => `${t}: ${lat}, ${lng}`)
    .join("\n");
}
function textToCities(text: string): { cities: Record<string, [number, number]>; bad: string[] } {
  const cities: Record<string, [number, number]> = {};
  const bad: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^(.+?)\s*:\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
    if (!m) bad.push(line);
    else cities[m[1].trim().toLowerCase()] = [Number(m[2]), Number(m[3])];
  }
  return { cities, bad };
}

export function AreaSection({ market: m }: { market: MarketRecord }) {
  const init = () => ({
    cities: citiesToText(m.cities),
    areaCodes: m.areaCodes.join(", "),
    areaPhrase: m.areaPhrase ?? "",
    townPhrases: recordToLines(m.townPhrases),
    portfolioArea: m.portfolioArea ?? "",
    pageLocation: m.pageLocation ?? "",
    vcardCity: m.vcardCity ?? "",
    vcardNote: m.vcardNote ?? "",
    subRegions: subRegionsToText(m.subRegions ?? []),
    areaSlug: m.areaSlug ?? "",
    pageTitle: m.areaPage?.title ?? "",
    pageDescription: m.areaPage?.description ?? "",
    pageIntro: m.areaPage?.intro ?? "",
    pageRegion: m.areaPage?.region ?? "",
    pageTowns: (m.areaPage?.towns ?? []).join(", "),
  });
  const [f, setF] = useState(init);
  const set = (k: keyof ReturnType<typeof init>, v: string) => setF((p) => ({ ...p, [k]: v }));
  const towns = Object.keys(m.cities).sort();
  const page = m.areaPage;

  return (
    <Section
      title="Area"
      action={
        <EditDialog
          wide
          title={`Area · ${m.label}`}
          onOpen={() => setF(init())}
          save={() => {
            const { cities, bad } = textToCities(f.cities);
            if (bad.length) return Promise.resolve({ error: `Town lines need "town: lat, lng" — ${bad[0]}` });
            const hasPage = [f.pageTitle, f.pageDescription, f.pageIntro, f.pageRegion, f.pageTowns].some((x) => x.trim());
            return save(m.key, {
              cities,
              areaCodes: list(f.areaCodes),
              areaPhrase: f.areaPhrase,
              townPhrases: linesToRecord(f.townPhrases),
              portfolioArea: f.portfolioArea,
              pageLocation: f.pageLocation,
              vcardCity: f.vcardCity,
              vcardNote: f.vcardNote,
              subRegions: textToSubRegions(f.subRegions),
              areaSlug: f.areaSlug,
              areaPage: hasPage
                ? {
                    title: f.pageTitle || undefined,
                    description: f.pageDescription || undefined,
                    intro: f.pageIntro || undefined,
                    region: f.pageRegion || undefined,
                    towns: list(f.pageTowns),
                  }
                : null,
            });
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Towns (town: lat, lng per line)" className="sm:col-span-2">
              <Textarea rows={5} value={f.cities} onChange={(e) => set("cities", e.target.value)} className="font-mono text-xs" />
            </Field>
            <Field label="Area codes">
              <Input value={f.areaCodes} onChange={(e) => set("areaCodes", e.target.value)} placeholder="541, 458" />
            </Field>
            <Field label="{{area}} phrase">
              <Input value={f.areaPhrase} onChange={(e) => set("areaPhrase", e.target.value)} />
            </Field>
            <Field label="{{area}} per town (town: wording)" className="sm:col-span-2">
              <Textarea rows={3} value={f.townPhrases} onChange={(e) => set("townPhrases", e.target.value)} />
            </Field>
            <Field label="Sub-regions (name | towns, … | {{area}} wording)" className="sm:col-span-2">
              <Textarea
                rows={3}
                value={f.subRegions}
                onChange={(e) => set("subRegions", e.target.value)}
                placeholder="Roseburg | roseburg, sutherlin | in the Roseburg area"
              />
            </Field>
            <Field label="Portfolio area">
              <Input value={f.portfolioArea} onChange={(e) => set("portfolioArea", e.target.value)} />
            </Field>
            <Field label="Page footer location">
              <Input value={f.pageLocation} onChange={(e) => set("pageLocation", e.target.value)} />
            </Field>
            <Field label="vCard city">
              <Input value={f.vcardCity} onChange={(e) => set("vcardCity", e.target.value)} />
            </Field>
            <Field label="vCard note">
              <Input value={f.vcardNote} onChange={(e) => set("vcardNote", e.target.value)} />
            </Field>
            <Field label="Area page slug">
              <Input value={f.areaSlug} onChange={(e) => set("areaSlug", e.target.value.toLowerCase())} placeholder="bend" />
            </Field>
            <Field label="Area page region">
              <Input value={f.pageRegion} onChange={(e) => set("pageRegion", e.target.value)} />
            </Field>
            <Field label="Area page title" className="sm:col-span-2">
              <Input value={f.pageTitle} onChange={(e) => set("pageTitle", e.target.value)} />
            </Field>
            <Field label="Area page description" className="sm:col-span-2">
              <Textarea rows={2} value={f.pageDescription} onChange={(e) => set("pageDescription", e.target.value)} />
            </Field>
            <Field label="Area page intro" className="sm:col-span-2">
              <Textarea rows={3} value={f.pageIntro} onChange={(e) => set("pageIntro", e.target.value)} />
            </Field>
            <Field label="Area page towns" className="sm:col-span-2">
              <Input value={f.pageTowns} onChange={(e) => set("pageTowns", e.target.value)} />
            </Field>
          </div>
        </EditDialog>
      }
    >
      <Card className="p-4">
        <Rows>
          <Row k={`Towns (${towns.length})`} v={<span className="capitalize">{towns.join(", ")}</span>} />
          <Row k="Area codes" v={m.areaCodes.join(", ")} />
          <Row k="{{area}}" v={m.areaPhrase} />
          {Object.entries(m.townPhrases).map(([town, phrase]) => (
            <Row key={town} k={`{{area}} in ${town}`} v={phrase} />
          ))}
          {(m.subRegions ?? []).map((r) => (
            <Row
              key={r.name}
              k={`Sub-region ${r.name}`}
              v={`${r.towns.join(", ")}${r.areaPhrase ? ` · “${r.areaPhrase}”` : ""}`}
            />
          ))}
          <Row k="Portfolio area" v={m.portfolioArea} />
          <Row k="Footer" v={m.pageLocation} />
          <Row k="vCard" v={[m.vcardCity, m.vcardNote].filter(Boolean).join(" · ")} />
          <Row
            k="Area page"
            v={
              m.areaSlug ? (
                <Link href={`/area/${m.areaSlug}`} className="underline" target="_blank">
                  /area/{m.areaSlug}
                </Link>
              ) : null
            }
          />
          {page && (
            <>
              <Row k="Page title" v={page.title} />
              <Row k="Page description" v={page.description} />
              <Row k="Page intro" v={page.intro ? <span className="whitespace-pre-wrap">{page.intro}</span> : null} />
              <Row k="Page region" v={page.region} />
              <Row k="Page towns" v={(page.towns ?? []).join(", ")} />
            </>
          )}
        </Rows>
      </Card>
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Pricing

const priceLabel = (key: string) => PRICE_FIELDS.find((p) => p.key === key)?.label ?? key;

export function PricingSection({
  market: m,
  templates,
  prices,
}: {
  market: MarketRecord;
  templates: PricingTemplateRow[];
  prices: EffectivePrice[];
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const init = () => ({
    template: m.pricingTemplate,
    overrides: Object.fromEntries(prices.map((p) => [p.key, p.source === "override" ? String(p.value) : ""])) as Record<
      string,
      string
    >,
  });
  const [f, setF] = useState(init);
  const templateLabel = templates.find((t) => t.key === m.pricingTemplate)?.label ?? m.pricingTemplate;

  const reset = (key: string) =>
    startTransition(async () => {
      const result = await resetMarketPrice(m.key, key);
      if (result.error) toast.error(result.error);
      else {
        toast.success(`${priceLabel(key)} back to the template`);
        router.refresh();
      }
    });

  return (
    <Section
      title="Pricing"
      action={
        <EditDialog
          title={`Pricing · ${m.label}`}
          onOpen={() => setF(init())}
          save={() => {
            const overrides: Record<string, number> = {};
            for (const [k, v] of Object.entries(f.overrides)) {
              const n = num(v);
              if (n != null) overrides[k] = n;
            }
            return save(m.key, { pricingTemplate: f.template, prices: overrides });
          }}
        >
          <Field label="Pricing template">
            <Select value={f.template} onValueChange={(v) => setF((p) => ({ ...p, template: v }))}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {templates.map((t) => (
                  <SelectItem key={t.key} value={t.key}>
                    {t.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            {prices.map((p) => (
              <Field key={p.key} label={priceLabel(p.key)}>
                <Input
                  inputMode="numeric"
                  value={f.overrides[p.key] ?? ""}
                  placeholder={String(p.templateValue)}
                  onChange={(e) => setF((prev) => ({ ...prev, overrides: { ...prev.overrides, [p.key]: e.target.value } }))}
                />
              </Field>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">Blank = the template&apos;s price. {PRICE_HINT}</p>
        </EditDialog>
      }
    >
      <Card className="p-0 gap-0">
        <div className="px-4 py-2.5 border-b text-sm">
          <span className="text-muted-foreground">Template</span> <span className="font-medium">{templateLabel}</span>
        </div>
        {prices.map((p) => (
          <div key={p.key} className="flex items-center gap-3 px-4 py-2 border-b last:border-0 text-sm">
            <span className="flex-1">{priceLabel(p.key)}</span>
            <span className="tabular-nums font-medium">{dollars(p.value)}</span>
            <Badge
              variant="outline"
              className={cn("w-20 justify-center", p.source === "override" ? "text-foreground" : "text-muted-foreground")}
            >
              {p.source === "override" ? "override" : "template"}
            </Badge>
            <Button
              size="icon"
              variant="ghost"
              className="size-7"
              disabled={p.source !== "override" || isPending}
              onClick={() => reset(p.key)}
              aria-label={`Reset ${priceLabel(p.key)} to the template`}
              title={p.source === "override" ? `Reset to ${dollars(p.templateValue)}` : undefined}
            >
              <RotateCcw className="size-3.5" />
            </Button>
          </div>
        ))}
      </Card>
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Packages (markets.pricing_menu, lib/pricingMenu.ts)

type PackageDraft = {
  key: string;
  name: string;
  price: string;
  tagline: string;
  includes: MenuService[];
  featured: boolean;
  quoted: boolean;
  addOnPrices: Partial<Record<MenuService, string>>;
};

const ADD_ON_LABELS: Record<AddOnConfigKey, string> = {
  drone: SERVICE_SHORT_LABELS.drone,
  floorPlan: SERVICE_SHORT_LABELS.floorPlan,
  zillow3d: SERVICE_SHORT_LABELS.zillow3d,
  reel: SERVICE_SHORT_LABELS.reel,
  socialWalkthrough: SERVICE_SHORT_LABELS.socialWalkthrough,
  video: SERVICE_SHORT_LABELS.video,
  twilight: TWILIGHT_NAME,
  staging: "Virtual staging",
  flyers: "Printed flyers",
};

/** The saved add-on order, then every other config key in the standard order. */
const fullAddOnOrder = (saved: readonly AddOnConfigKey[] | undefined): AddOnConfigKey[] => [
  ...(saved ?? []),
  ...ADD_ON_CONFIG_KEYS.filter((k) => !(saved ?? []).includes(k)),
];

export function PackagesSection({ market: m, prices }: { market: MarketRecord; prices: EffectivePrice[] }) {
  const menu = m.pricingMenu;
  const eff = Object.fromEntries(prices.map((p) => [p.key, p.value])) as unknown as PortfolioPrices;
  const resolved = resolveMenu(eff, menu);
  const partsOf = new Map((resolved?.packages ?? []).map((p) => [p.key, p.partsTotal]));

  const init = () => ({
    packages: (menu?.packages ?? []).map(
      (p): PackageDraft => ({
        key: p.key,
        name: p.name,
        price: String(p.price),
        tagline: p.tagline ?? "",
        includes: p.includes,
        featured: !!p.featured,
        quoted: !!p.quoted,
        addOnPrices: Object.fromEntries(Object.entries(p.addOnPrices ?? {}).map(([k, v]) => [k, String(v)])) as Partial<
          Record<MenuService, string>
        >,
      })
    ),
    notes: (menu?.notes ?? []).join("\n"),
    autoSwitch: menu?.autoSwitch === true,
    addOnOrder: fullAddOnOrder(menu?.addOnOrder),
    emphasis: { ...(menu?.emphasis ?? {}) } as Partial<Record<AddOnConfigKey, AddOnEmphasis>>,
  });
  const [f, setF] = useState(init);
  const moveAddOn = (i: number, d: -1 | 1) =>
    setF((prev) => {
      const next = [...prev.addOnOrder];
      const j = i + d;
      if (j < 0 || j >= next.length) return prev;
      [next[i], next[j]] = [next[j], next[i]];
      return { ...prev, addOnOrder: next };
    });
  const setEmphasis = (k: AddOnConfigKey, v: AddOnEmphasis) =>
    setF((prev) => {
      const emphasis: Partial<Record<AddOnConfigKey, AddOnEmphasis>> = {};
      for (const [key, val] of Object.entries(prev.emphasis) as [AddOnConfigKey, AddOnEmphasis][]) {
        // At most one push: pushing one turns any other push back to normal.
        if (key !== k && !(v === "push" && val === "push")) emphasis[key] = val;
      }
      if (v !== "normal") emphasis[k] = v;
      return { ...prev, emphasis };
    });
  const setPkg = (i: number, patch: Partial<PackageDraft>) =>
    setF((prev) => ({ ...prev, packages: prev.packages.map((p, j) => (j === i ? { ...p, ...patch } : p)) }));
  const move = (i: number, d: -1 | 1) =>
    setF((prev) => {
      const next = [...prev.packages];
      const j = i + d;
      if (j < 0 || j >= next.length) return prev;
      [next[i], next[j]] = [next[j], next[i]];
      return { ...prev, packages: next };
    });

  return (
    <Section
      title="Packages"
      action={
        <EditDialog
          wide
          title={`Packages · ${m.label}`}
          onOpen={() => setF(init())}
          save={() => {
            const next: PricingMenu = {
              packages: f.packages.map((p) => {
                const addOnPrices: Partial<Record<MenuService, number>> = {};
                for (const s of MENU_SERVICES) {
                  const n = num(p.addOnPrices[s] ?? "");
                  if (n != null && n > 0 && !p.includes.includes(s)) addOnPrices[s] = n;
                }
                return {
                  key: p.key || p.name,
                  name: p.name,
                  price: num(p.price) ?? 0,
                  includes: p.includes,
                  ...(p.tagline.trim() ? { tagline: p.tagline.trim() } : {}),
                  ...(p.featured ? { featured: true } : {}),
                  ...(p.quoted ? { quoted: true } : {}),
                  ...(Object.keys(addOnPrices).length ? { addOnPrices } : {}),
                };
              }),
              notes: f.notes.split("\n").map((x) => x.trim()).filter(Boolean),
              // Add-on order and emphasis only matter with auto-switch; kept when already saved, so turning it off doesn't lose them.
              ...(f.autoSwitch ? { autoSwitch: true } : {}),
              ...(f.autoSwitch || menu?.addOnOrder ? { addOnOrder: f.addOnOrder } : {}),
              ...((f.autoSwitch || menu?.emphasis) && Object.keys(f.emphasis).length ? { emphasis: f.emphasis } : {}),
            };
            return updateMarketPricingMenu(m.key, next);
          }}
        >
          <div className="flex flex-col gap-3">
            {f.packages.map((p, i) => {
              const addOnServices = MENU_SERVICES.filter((s) => s !== "photos" && !p.includes.includes(s));
              return (
              <Card key={i} className="p-3 gap-3">
                <div className="grid grid-cols-[1fr_6rem] gap-3">
                  <Field label="Name">
                    <Input value={p.name} onChange={(e) => setPkg(i, { name: e.target.value })} />
                  </Field>
                  <Field label="Price">
                    <Input inputMode="numeric" value={p.price} onChange={(e) => setPkg(i, { price: e.target.value })} />
                  </Field>
                </div>
                <Field label="Tagline (optional)">
                  <Input value={p.tagline} placeholder="For most listings" onChange={(e) => setPkg(i, { tagline: e.target.value })} />
                </Field>
                <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
                  {MENU_SERVICES.map((s) => (
                    <label key={s} className={cn("flex items-center gap-1.5", s === "photos" && "text-muted-foreground")}>
                      <input
                        type="checkbox"
                        checked={s === "photos" || p.includes.includes(s)}
                        disabled={s === "photos"}
                        onChange={(e) =>
                          setPkg(i, {
                            includes: MENU_SERVICES.filter((x) => (x === s ? e.target.checked : x === "photos" || p.includes.includes(x))),
                          })
                        }
                      />
                      {SERVICE_LABELS[s]}
                    </label>
                  ))}
                </div>
                {addOnServices.length > 0 && (
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {addOnServices.map((s) => (
                      <Field key={s} label={`${SERVICE_LABELS[s]} price on this package`}>
                        <Input
                          inputMode="numeric"
                          value={p.addOnPrices[s] ?? ""}
                          placeholder="Market price"
                          onChange={(e) => setPkg(i, { addOnPrices: { ...p.addOnPrices, [s]: e.target.value } })}
                        />
                      </Field>
                    ))}
                  </div>
                )}
                <div className="flex items-center gap-2 text-sm">
                  <label className="flex items-center gap-1.5 flex-1">
                    <input
                      type="radio"
                      name="featured-package"
                      checked={p.featured}
                      onChange={() => setF((prev) => ({ ...prev, packages: prev.packages.map((q, j) => ({ ...q, featured: j === i })) }))}
                    />
                    Featured
                  </label>
                  {p.featured && (
                    <Button size="sm" variant="ghost" onClick={() => setPkg(i, { featured: false })}>
                      Unfeature
                    </Button>
                  )}
                  <label className="flex items-center gap-1.5">
                    <input
                      type="radio"
                      name="quoted-package"
                      checked={p.quoted}
                      onChange={() => setF((prev) => ({ ...prev, packages: prev.packages.map((q, j) => ({ ...q, quoted: j === i })) }))}
                    />
                    Quoted in texts
                  </label>
                  <Button size="icon" variant="ghost" className="size-7" disabled={i === 0} onClick={() => move(i, -1)} aria-label="Move up">
                    <ArrowUp className="size-3.5" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-7"
                    disabled={i === f.packages.length - 1}
                    onClick={() => move(i, 1)}
                    aria-label="Move down"
                  >
                    <ArrowDown className="size-3.5" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-7"
                    onClick={() => setF((prev) => ({ ...prev, packages: prev.packages.filter((_, j) => j !== i) }))}
                    aria-label="Remove package"
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </Card>
              );
            })}
            <Button
              variant="outline"
              size="sm"
              className="w-fit"
              onClick={() =>
                setF((prev) => ({
                  ...prev,
                  packages: [
                    ...prev.packages,
                    { key: "", name: "", price: "", tagline: "", includes: ["photos"], featured: false, quoted: false, addOnPrices: {} },
                  ],
                }))
              }
            >
              <Plus /> Add package
            </Button>
          </div>
          <Field label="Notes (one per line)">
            <Textarea rows={3} value={f.notes} onChange={(e) => setF((prev) => ({ ...prev, notes: e.target.value }))} />
          </Field>
          <label className="flex items-center gap-1.5 text-sm">
            <input type="checkbox" checked={f.autoSwitch} onChange={(e) => setF((prev) => ({ ...prev, autoSwitch: e.target.checked }))} />
            Auto-switch to the cheapest package
          </label>
          {f.autoSwitch && (
            <Field label="Add-on order and emphasis (push = Popular badge, at most one; quiet = Also available)">
              <Card className="p-0 gap-0">
                {f.addOnOrder.map((k, i) => (
                  <div key={k} className="flex items-center gap-2 px-3 py-1.5 border-b last:border-0 text-sm">
                    <span className="flex-1 min-w-0">{ADD_ON_LABELS[k]}</span>
                    <select
                      className="h-7 rounded-md border bg-background px-1.5 text-sm"
                      value={f.emphasis[k] ?? "normal"}
                      onChange={(e) => setEmphasis(k, e.target.value as AddOnEmphasis)}
                      aria-label={`${ADD_ON_LABELS[k]} emphasis`}
                    >
                      <option value="push">Push</option>
                      <option value="normal">Normal</option>
                      <option value="quiet">Quiet</option>
                    </select>
                    <Button size="icon" variant="ghost" className="size-7" disabled={i === 0} onClick={() => moveAddOn(i, -1)} aria-label="Move up">
                      <ArrowUp className="size-3.5" />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-7"
                      disabled={i === f.addOnOrder.length - 1}
                      onClick={() => moveAddOn(i, 1)}
                      aria-label="Move down"
                    >
                      <ArrowDown className="size-3.5" />
                    </Button>
                  </div>
                ))}
              </Card>
            </Field>
          )}
          <p className="text-xs text-muted-foreground">No packages and no notes = the standard photos + bundle layout. {PRICE_HINT}</p>
        </EditDialog>
      }
    >
      {!menu ? (
        <p className="text-sm text-muted-foreground">No packages — pages show the standard photos + bundle layout</p>
      ) : (
        <Card className="p-0 gap-0">
          {menu.packages.map((p) => {
            const missing = p.includes.filter((s) => !offersService(eff, s));
            const parts = partsOf.get(p.key);
            return (
              <div
                key={p.key}
                className={cn("flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 border-b last:border-0 text-sm", missing.length > 0 && "opacity-50")}
              >
                <span className="font-medium">{p.name}</span>
                {p.featured && <Badge variant="outline">Featured</Badge>}
                {p.quoted && <Badge variant="outline">Quoted in texts</Badge>}
                <span className="flex-1 min-w-0 text-muted-foreground">{p.includes.map((s) => SERVICE_SHORT_LABELS[s]).join(", ")}</span>
                {missing.length > 0 ? (
                  <span className="text-xs text-muted-foreground">needs {missing.map((s) => SERVICE_SHORT_LABELS[s]).join(", ")}</span>
                ) : (
                  parts != null && <span className="text-xs text-muted-foreground tabular-nums">parts {dollars(parts)}</span>
                )}
                <span className="tabular-nums font-medium">{dollars(p.price)}</span>
              </div>
            );
          })}
          {menu.autoSwitch && (
            <p className="px-4 py-2 border-b text-xs text-muted-foreground">
              Auto-switch on · add-ons:{" "}
              {fullAddOnOrder(menu.addOnOrder)
                .map((k) => `${ADD_ON_LABELS[k]}${menu.emphasis?.[k] === "push" ? " (push)" : menu.emphasis?.[k] === "quiet" ? " (quiet)" : ""}`)
                .join(", ")}
            </p>
          )}
          {menu.notes.length > 0 && (
            <ul className="px-4 py-2 text-xs text-muted-foreground flex flex-col gap-0.5">
              {menu.notes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          )}
        </Card>
      )}
      <p className="text-xs text-muted-foreground">{PRICE_HINT}</p>
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Phones & lines

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const LINE_KINDS = [
  { key: "imessage_bridge", label: "iMessage bridge" },
  { key: "iphone", label: "iPhone" },
  { key: "personal", label: "Personal" },
] as const;
const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
const toMin = (s: string) => {
  const m = s.match(/^(\d{1,2}):(\d{2})$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
};
const kindLabel = (k: string) => LINE_KINDS.find((x) => x.key === k)?.label ?? k;
const NONE = "__none";

export function PhonesSection({ market: m, lines, allLines }: { market: MarketRecord; lines: LineRow[]; allLines: LineRow[] }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const init = () => ({ phone: m.phone ?? "", websitePhone: m.websitePhone ?? "" });
  const [f, setF] = useState(init);
  const others = allLines.filter((l) => l.marketKey !== m.key);

  const assign = (id: string) =>
    startTransition(async () => {
      const result = await updateLine(id, { marketKey: m.key });
      if (result.error) toast.error(result.error);
      else {
        toast.success("Line moved to this market");
        router.refresh();
      }
    });

  return (
    <Section
      title="Phones & lines"
      action={
        <EditDialog
          title={`Phone numbers · ${m.label}`}
          onOpen={() => setF(init())}
          save={() => save(m.key, { phone: f.phone, websitePhone: f.websitePhone })}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Agent-facing number">
              <Input value={f.phone} onChange={(e) => setF((p) => ({ ...p, phone: e.target.value }))} placeholder="+1…" />
            </Field>
            <Field label="Website number (blank = same)">
              <Input
                value={f.websitePhone}
                onChange={(e) => setF((p) => ({ ...p, websitePhone: e.target.value }))}
                placeholder="+1…"
              />
            </Field>
          </div>
          <p className="text-xs text-muted-foreground">Each line below has its own Edit.</p>
        </EditDialog>
      }
    >
      <Card className="p-0 gap-0">
        <div className="px-4 py-2.5 border-b text-sm flex flex-wrap gap-x-6 gap-y-1">
          <span>
            <span className="text-muted-foreground">Agent-facing</span> {m.phone ?? "–"}
          </span>
          <span>
            <span className="text-muted-foreground">Website</span> {m.websitePhone ?? "same"}
          </span>
        </div>
        {lines.length === 0 && <p className="px-4 py-2.5 text-sm text-muted-foreground">No lines serve this market.</p>}
        {lines.map((l) => (
          <div key={l.id} className="flex flex-col sm:flex-row sm:items-start gap-2 px-4 py-2.5 border-b last:border-0 text-sm">
            <div className="flex-1 min-w-0 flex flex-col gap-0.5">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-medium tabular-nums">{l.phone}</span>
                {l.label && <span className="text-muted-foreground">{l.label}</span>}
                <Badge variant="outline">{kindLabel(l.kind)}</Badge>
                {l.autoSend ? <Badge variant="secondary">Auto-send</Badge> : <Badge variant="outline" className="text-muted-foreground">Manual</Badge>}
                {l.pausedReason && (
                  <Badge variant="secondary" className="bg-amber-500/10 text-amber-700 dark:text-amber-300">
                    Paused: {l.pausedReason}
                  </Badge>
                )}
              </div>
              <span className="text-xs text-muted-foreground">
                {l.deviceLabel ?? "no device"}
                {l.appleId && ` · ${l.appleId}`} · cap {l.dailyCap}/day · {hhmm(l.sendStartMinute)}–{hhmm(l.sendEndMinute)}
                {l.breakStartMinute != null && l.breakEndMinute != null && ` (break ${hhmm(l.breakStartMinute)}–${hhmm(l.breakEndMinute)})`}{" "}
                {l.sendDays.map((d) => DAYS[d]).join(" ")} · {l.timeZone} · last seen {fmtDateTime(l.lastSeenAt) ?? "never"}
              </span>
            </div>
            <LineDialog line={l} />
          </div>
        ))}
      </Card>
      {others.length > 0 && (
        <div className="flex items-center gap-2">
          <Select value={NONE} onValueChange={(v) => v !== NONE && assign(v)} disabled={isPending}>
            <SelectTrigger size="sm" className="w-64">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>Move another line here…</SelectItem>
              {others.map((l) => (
                <SelectItem key={l.id} value={l.id}>
                  {l.phone}
                  {l.label ? ` · ${l.label}` : ""}
                  {l.marketKey ? ` (${l.marketKey})` : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
    </Section>
  );
}

/**
 * One line's edit dialog. On a market page it offers "Remove from this
 * market"; given `markets` (the Settings card) it offers a market picker.
 */
export function LineDialog({ line: l, markets }: { line: LineRow; markets?: { key: string; label: string }[] }) {
  const init = () => ({
    marketKey: l.marketKey ?? NONE,
    label: l.label ?? "",
    kind: l.kind,
    deviceLabel: l.deviceLabel ?? "",
    appleId: l.appleId ?? "",
    autoSend: l.autoSend,
    dailyCap: String(l.dailyCap),
    start: hhmm(l.sendStartMinute),
    end: hhmm(l.sendEndMinute),
    breakStart: l.breakStartMinute != null ? hhmm(l.breakStartMinute) : "",
    breakEnd: l.breakEndMinute != null ? hhmm(l.breakEndMinute) : "",
    days: l.sendDays,
    timeZone: l.timeZone,
    clearPause: false,
    unassign: false,
  });
  const [f, setF] = useState(init);
  const set = <K extends keyof ReturnType<typeof init>>(k: K, v: ReturnType<typeof init>[K]) => setF((p) => ({ ...p, [k]: v }));

  return (
    <EditDialog
      title={`Line ${l.phone}`}
      onOpen={() => setF(init())}
      save={() => {
        const start = toMin(f.start);
        const end = toMin(f.end);
        if (start == null || end == null) return Promise.resolve({ error: "Send window times are HH:MM" });
        const breakStart = f.breakStart ? toMin(f.breakStart) : null;
        const breakEnd = f.breakEnd ? toMin(f.breakEnd) : null;
        if ((f.breakStart && breakStart == null) || (f.breakEnd && breakEnd == null))
          return Promise.resolve({ error: "Break times are HH:MM" });
        const patch: LinePatch = {
          label: f.label,
          kind: f.kind as LinePatch["kind"],
          deviceLabel: f.deviceLabel,
          appleId: f.appleId,
          autoSend: f.autoSend,
          dailyCap: num(f.dailyCap) ?? l.dailyCap,
          sendStartMinute: start,
          sendEndMinute: end,
          breakStartMinute: breakStart,
          breakEndMinute: breakEnd,
          sendDays: [...f.days].sort(),
          timeZone: f.timeZone,
        };
        if (f.clearPause) patch.pausedReason = null;
        if (markets) {
          const next = f.marketKey === NONE ? null : f.marketKey;
          if (next !== l.marketKey) patch.marketKey = next;
        } else if (f.unassign) patch.marketKey = null;
        return updateLine(l.id, patch);
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Label">
          <Input value={f.label} onChange={(e) => set("label", e.target.value)} />
        </Field>
        <Field label="Kind">
          <Select value={f.kind} onValueChange={(v) => set("kind", v)}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {LINE_KINDS.map((k) => (
                <SelectItem key={k.key} value={k.key}>
                  {k.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field label="Device">
          <Input value={f.deviceLabel} onChange={(e) => set("deviceLabel", e.target.value)} placeholder="Mac sender" />
        </Field>
        <Field label="Apple ID">
          <Input value={f.appleId} onChange={(e) => set("appleId", e.target.value)} />
        </Field>
        <Field label="Daily cap">
          <Input inputMode="numeric" value={f.dailyCap} onChange={(e) => set("dailyCap", e.target.value)} />
        </Field>
        <Field label="Time zone">
          <Input value={f.timeZone} onChange={(e) => set("timeZone", e.target.value)} />
        </Field>
        <Field label="Window start">
          <Input type="time" value={f.start} onChange={(e) => set("start", e.target.value)} />
        </Field>
        <Field label="Window end">
          <Input type="time" value={f.end} onChange={(e) => set("end", e.target.value)} />
        </Field>
        <Field label="Break start (cold texts pause)">
          <Input type="time" value={f.breakStart} onChange={(e) => set("breakStart", e.target.value)} />
        </Field>
        <Field label="Break end">
          <Input type="time" value={f.breakEnd} onChange={(e) => set("breakEnd", e.target.value)} />
        </Field>
        <Field label="Send days" className="sm:col-span-2">
          <div className="flex flex-wrap gap-1">
            {DAYS.map((d, i) => {
              const on = f.days.includes(i);
              return (
                <Button
                  key={d}
                  type="button"
                  size="sm"
                  variant={on ? "default" : "outline"}
                  onClick={() => set("days", on ? f.days.filter((x) => x !== i) : [...f.days, i])}
                >
                  {d}
                </Button>
              );
            })}
          </div>
        </Field>
        <label className="flex items-center gap-2 text-sm">
          <Switch checked={f.autoSend} onCheckedChange={(v) => set("autoSend", v)} /> Auto-send
        </label>
        {l.pausedReason && (
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={f.clearPause} onCheckedChange={(v) => set("clearPause", v)} /> Clear pause ({l.pausedReason})
          </label>
        )}
        {markets ? (
          <Field label="Market" className="sm:col-span-2">
            <Select value={f.marketKey} onValueChange={(v) => set("marketKey", v)}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>No market</SelectItem>
                {markets.map((mk) => (
                  <SelectItem key={mk.key} value={mk.key}>
                    {mk.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        ) : (
          <label className="flex items-center gap-2 text-sm sm:col-span-2">
            <Switch checked={f.unassign} onCheckedChange={(v) => set("unassign", v)} /> Remove from this market
          </label>
        )}
        <p className="text-xs text-muted-foreground sm:col-span-2">Last seen {fmtDateTime(l.lastSeenAt) ?? "never"} (set by the bridge).</p>
      </div>
    </EditDialog>
  );
}

// ---------------------------------------------------------------------------
// Outreach

export function OutreachSection({ market: m }: { market: MarketRecord }) {
  const o = m.outreach ?? {};
  const init = () => ({
    jobsPerWeek: String(m.jobsPerWeek),
    coldTextsPerWeek: str(o.coldTextsPerWeek),
    priceFloor: str(o.priceFloor),
    brokers: (o.assignedMediaBrokers ?? []).join("\n"),
  });
  const [f, setF] = useState(init);
  const set = (k: keyof ReturnType<typeof init>, v: string) => setF((p) => ({ ...p, [k]: v }));

  return (
    <Section
      title="Outreach"
      action={
        <EditDialog
          title={`Outreach · ${m.label}`}
          onOpen={() => setF(init())}
          save={() =>
            save(m.key, {
              jobsPerWeek: num(f.jobsPerWeek) ?? 0,
              outreach: {
                coldTextsPerWeek: num(f.coldTextsPerWeek),
                priceFloor: num(f.priceFloor),
                assignedMediaBrokers: list(f.brokers),
              },
            })
          }
        >
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Jobs / week">
              <Input inputMode="decimal" value={f.jobsPerWeek} onChange={(e) => set("jobsPerWeek", e.target.value)} />
            </Field>
            <Field label="Cold texts / week">
              <Input inputMode="numeric" value={f.coldTextsPerWeek} onChange={(e) => set("coldTextsPerWeek", e.target.value)} />
            </Field>
            <Field label="Price floor ($)">
              <Input inputMode="numeric" value={f.priceFloor} onChange={(e) => set("priceFloor", e.target.value)} />
            </Field>
            <Field label="Assigned media brokers (one per line)" className="sm:col-span-3">
              <Textarea rows={3} value={f.brokers} onChange={(e) => set("brokers", e.target.value)} />
            </Field>
          </div>
        </EditDialog>
      }
    >
      <Card className="p-4">
        <Rows>
          <Row k="Jobs / week" v={String(m.jobsPerWeek)} />
          <Row k="Cold texts / week" v={o.coldTextsPerWeek != null ? String(o.coldTextsPerWeek) : null} />
          <Row k="Price floor" v={o.priceFloor != null ? dollars(o.priceFloor) : null} />
          <Row k="Assigned media brokers" v={(o.assignedMediaBrokers ?? []).join(", ")} />
        </Rows>
      </Card>
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Leads (read-only counts)

export function LeadsSection({ marketKey, open, newToday }: { marketKey: string; open: number; newToday: number }) {
  return (
    <Section
      title="Leads"
      action={
        <Button size="sm" variant="outline" asChild>
          <Link href={`/?market=${marketKey}`}>Open leads board</Link>
        </Button>
      }
    >
      <div className="grid grid-cols-2 gap-4 sm:max-w-md">
        <Card className="p-4 gap-1">
          <span className="text-xs text-muted-foreground">Open leads</span>
          <span className="text-2xl font-semibold tabular-nums">{open}</span>
        </Card>
        <Card className="p-4 gap-1">
          <span className="text-xs text-muted-foreground">New today</span>
          <span className="text-2xl font-semibold tabular-nums">{newToday}</span>
        </Card>
      </div>
    </Section>
  );
}
