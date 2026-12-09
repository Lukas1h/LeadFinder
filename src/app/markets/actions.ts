"use server";

import { eq, sql } from "drizzle-orm";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db";
import { imessageLines, markets, pricingTemplates, shooters } from "@/db/schema";
import type { PortfolioPrices } from "@/lib/portfolioPrices";
import type { ShooterRates } from "@/db/schema";
import { geocodeAddress } from "@/lib/geocode";
import { DEFAULT_DRIVE, stateName, type MarketKind, type MarketStatus } from "@/lib/markets";
import { normalizePhone, EMAIL_RE } from "@/lib/normalize";
import { cleanPortfolioPrices } from "@/lib/portfolioPrices";

/**
 * Writes for the Markets page: the `markets` rows (lib/markets.ts) and the
 * shooters placed in them. Nothing here deletes a market or a shooter — a
 * dead market keeps its listings and history, and a shooter keeps their pay
 * record for the 1099, so both are paused or deactivated instead.
 *
 * Auth: the whole admin app sits behind Proxy's password gate
 * (src/proxy.ts, lib/adminSession.ts), which refuses every non-GET request
 * without a signed session — the same as every other action file in src/app.
 */

/** Any market write changes the tabs, quotas and the Markets page itself. */
function revalidateMarkets() {
  revalidatePath("/markets");
  revalidatePath("/markets/[key]", "page");
  revalidatePath("/");
}

function firstError(error: z.ZodError): string {
  return error.issues[0]?.message ?? "Check the form";
}

/** Drops keys the caller didn't send, so an update only touches what it names. */
function compact<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** "" and whitespace mean "nothing here", stored as null. */
function text(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed === "" ? null : trimmed;
}

const latSchema = z.number().min(-90, "Latitude must be between -90 and 90").max(90, "Latitude must be between -90 and 90");
const lngSchema = z
  .number()
  .min(-180, "Longitude must be between -180 and 180")
  .max(180, "Longitude must be between -180 and 180");

const keySchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9_]+$/, "Key: lowercase letters, digits and underscores only");

const stateSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2}$/, "Use a two-letter state code (OR, WA, …)");

const statusSchema = z.enum(["testing", "active", "paused", "killed"]);

const timeZoneSchema = z
  .string()
  .trim()
  .min(1)
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, "Unknown time zone (e.g. America/Los_Angeles)");

const priceField = z.number().nonnegative("Prices can't be negative").optional();
const pricesSchema = z.object({
  photo: priceField,
  drone: priceField,
  floorPlans: priceField,
  staging: priceField,
  twilight: priceField,
  video: priceField,
  bundle: priceField,
  socialEdit: priceField,
  fullPackage: priceField,
});

const marketInputSchema = z.object({
  key: keySchema,
  label: z.string().trim().min(1, "Give the market a label").optional(),
  /** Only honoured on create: local and regional are built in, and a row's kind never changes. */
  kind: z.enum(["local", "regional", "shooter"]).optional(),
  status: statusSchema.optional(),
  sortOrder: z.number().int().optional(),
  state: stateSchema.optional(),
  states: z.array(stateSchema).optional(),
  timeZone: timeZoneSchema.optional(),
  base: z
    .object({
      name: z.string().trim().min(1, "The base town needs a name"),
      lat: latSchema.optional(),
      lng: lngSchema.optional(),
    })
    .nullish(),
  pointArea: z
    .object({
      radiusMiles: z.number().positive("The point area needs a radius in miles"),
      minLat: latSchema.optional(),
      maxLat: latSchema.optional(),
      minLng: lngSchema.optional(),
      maxLng: lngSchema.optional(),
    })
    .nullish(),
  /** Town → [lat, lng]; keys are lowercased here, so the form can send any case. */
  cities: z.record(z.string().min(1), z.tuple([latSchema, lngSchema])).optional(),
  areaCodes: z
    .array(z.string().trim().regex(/^\d{3}$/, "Area codes are three digits"))
    .optional(),
  drive: z
    .object({
      startMinutes: z.number().nonnegative(),
      minutesPerMile: z.number().nonnegative(),
    })
    .optional(),
  areaPhrase: z.string().trim().nullish(),
  /** Town → its own {{area}} wording; keys lowercased, blank wordings dropped. */
  townPhrases: z.record(z.string(), z.string()).optional(),
  portfolioArea: z.string().trim().nullish(),
  pageLocation: z.string().trim().nullish(),
  vcardCity: z.string().trim().nullish(),
  vcardNote: z.string().trim().nullish(),
  jobsPerWeek: z.number().nonnegative("Jobs a week can't be negative").optional(),
  prices: pricesSchema.optional(),
  listingsStreetOnly: z.boolean().optional(),
  testimonialNameOnly: z.boolean().optional(),
  notes: z.string().trim().nullish(),
});

export type MarketInput = z.input<typeof marketInputSchema>;

/**
 * A town name is all the geocoder (lib/geocode.ts) gets for a market's base or
 * a town added by name. There is no town-only helper there: geocodeAddress's
 * Nominatim fallback resolves "Portland, OR" fine, and a miss returns null so
 * the caller can ask for lat/lng instead of guessing.
 */
async function geocodeTown(name: string, state: string): Promise<{ lat: number; lng: number } | null> {
  const point = await geocodeAddress({ street: name, state });
  return point ? { lat: point.lat, lng: point.lng } : null;
}

/** Every town key lowercase, as lib/markets.ts matches them. */
function lowercaseCities(cities: Record<string, [number, number]>): Record<string, [number, number]> {
  return Object.fromEntries(Object.entries(cities).map(([town, at]) => [town.trim().toLowerCase(), at]));
}

function cleanTownPhrases(phrases: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(phrases)
      .map(([town, phrase]) => [town.trim().toLowerCase(), phrase.trim()])
      .filter(([town, phrase]) => town && phrase)
  );
}

/**
 * Creates a shooter market, or updates an existing row by its key (the key is
 * immutable). Local and regional are built in and can't be created; their rows
 * can still be edited, but their kind never changes.
 */
export async function saveMarket(input: MarketInput): Promise<{ error?: string }> {
  const parsed = marketInputSchema.safeParse(input);
  if (!parsed.success) return { error: firstError(parsed.error) };
  const m = parsed.data;

  const [existing] = await db.select().from(markets).where(eq(markets.key, m.key));
  if (!existing && (m.kind ?? "shooter") !== "shooter") {
    return { error: "Local and regional markets are built in — only shooter markets can be added." };
  }

  const kind: MarketKind = existing ? (existing.kind as MarketKind) : "shooter";
  const state = m.state ?? existing?.state ?? "OR";

  // A base with a name but no coordinates is geocoded once, here, and stored.
  const incomingBase = m.base === undefined ? (existing?.base ?? null) : m.base;
  let base: { name: string; lat: number; lng: number } | null = null;
  if (incomingBase) {
    if (incomingBase.lat != null && incomingBase.lng != null) {
      base = { name: incomingBase.name, lat: incomingBase.lat, lng: incomingBase.lng };
    } else {
      const point = await geocodeTown(incomingBase.name, state);
      if (!point) {
        return {
          error: `Couldn't find ${incomingBase.name}, ${stateName(state)}. Enter the base town's latitude and longitude.`,
        };
      }
      base = { name: incomingBase.name, ...point };
    }
  }
  const pointArea = m.pointArea === undefined ? (existing?.pointArea ?? null) : m.pointArea;

  if (kind === "shooter" && !base) return { error: "A shooter market needs a base town." };
  if (kind === "shooter" && (!pointArea || !(pointArea.radiusMiles > 0))) {
    return { error: "A shooter market needs a point-area radius (radiusMiles)." };
  }

  if (!existing) {
    if (!m.label) return { error: "Give the market a label" };
    const name = base!.name;
    await db.insert(markets).values({
      key: m.key,
      label: m.label,
      kind: "shooter",
      status: m.status ?? "testing",
      sortOrder: m.sortOrder ?? 100,
      state,
      states: m.states ?? [],
      timeZone: m.timeZone ?? "America/Los_Angeles",
      base,
      cities: lowercaseCities(m.cities ?? {}),
      pointArea,
      areaCodes: m.areaCodes ?? [],
      drive: m.drive ?? DEFAULT_DRIVE,
      // A blank wording is filled from the base town, so a new market reads
      // right before Lukas has typed any of it.
      areaPhrase: text(m.areaPhrase) ?? `in the ${name} area`,
      townPhrases: cleanTownPhrases(m.townPhrases ?? {}),
      portfolioArea: text(m.portfolioArea) ?? `the ${name} area`,
      pageLocation: text(m.pageLocation) ?? `${name}, ${stateName(state)}`,
      vcardCity: text(m.vcardCity) ?? name,
      vcardNote: text(m.vcardNote),
      jobsPerWeek: m.jobsPerWeek ?? 0,
      prices: cleanPortfolioPrices(m.prices),
      listingsStreetOnly: m.listingsStreetOnly ?? false,
      testimonialNameOnly: m.testimonialNameOnly ?? false,
      launchedAt: new Date(),
      notes: text(m.notes),
    });
    revalidateMarkets();
    return {};
  }

  await db
    .update(markets)
    .set(
      compact({
        label: m.label,
        status: m.status,
        sortOrder: m.sortOrder,
        state: m.state,
        states: m.states,
        timeZone: m.timeZone,
        base: m.base === undefined ? undefined : base,
        cities: m.cities === undefined ? undefined : lowercaseCities(m.cities),
        pointArea: m.pointArea === undefined ? undefined : m.pointArea,
        areaCodes: m.areaCodes,
        drive: m.drive,
        areaPhrase: m.areaPhrase === undefined ? undefined : text(m.areaPhrase),
        townPhrases: m.townPhrases === undefined ? undefined : cleanTownPhrases(m.townPhrases),
        portfolioArea: m.portfolioArea === undefined ? undefined : text(m.portfolioArea),
        pageLocation: m.pageLocation === undefined ? undefined : text(m.pageLocation),
        vcardCity: m.vcardCity === undefined ? undefined : text(m.vcardCity),
        vcardNote: m.vcardNote === undefined ? undefined : text(m.vcardNote),
        jobsPerWeek: m.jobsPerWeek,
        prices: m.prices === undefined ? undefined : cleanPortfolioPrices(m.prices),
        listingsStreetOnly: m.listingsStreetOnly,
        testimonialNameOnly: m.testimonialNameOnly,
        notes: m.notes === undefined ? undefined : text(m.notes),
        updatedAt: new Date(),
      })
    )
    .where(eq(markets.key, m.key));
  revalidateMarkets();
  return {};
}

/**
 * Moves a market through its lifecycle. Killing stamps killedAt (and reviving
 * clears it); a market that never launched gets launchedAt the first time it
 * goes live, so "days live" starts when outreach did, not when the row was made.
 */
export async function setMarketStatus(key: string, status: MarketStatus): Promise<{ error?: string }> {
  const parsed = z.object({ key: z.string().trim().min(1), status: statusSchema }).safeParse({ key, status });
  if (!parsed.success) return { error: firstError(parsed.error) };

  const [row] = await db.select().from(markets).where(eq(markets.key, parsed.data.key));
  if (!row) return { error: "No market with that key" };

  const now = new Date();
  const live = status === "testing" || status === "active";
  await db
    .update(markets)
    .set({
      status,
      killedAt: status === "killed" ? now : null,
      launchedAt: row.launchedAt ?? (live ? now : null),
      updatedAt: now,
    })
    .where(eq(markets.key, row.key));
  revalidateMarkets();
  return {};
}

/**
 * Adds one town to a shooter market by name. The town list is what places a
 * listing before its geocode is consulted, so a miss here must not save a
 * bogus town with a made-up centre: the geocode either answers or the town
 * isn't added.
 */
export async function addMarketTown(key: string, town: string): Promise<{ error?: string }> {
  const name = town.trim();
  if (!name) return { error: "Enter a town name" };

  const [row] = await db
    .select({ key: markets.key, state: markets.state, cities: markets.cities })
    .from(markets)
    .where(eq(markets.key, key));
  if (!row) return { error: "No market with that key" };

  const point = await geocodeTown(name, row.state);
  if (!point) return { error: `Couldn't find ${name}, ${stateName(row.state)}. Check the spelling.` };

  await db
    .update(markets)
    .set({
      cities: { ...(row.cities ?? {}), [name.toLowerCase()]: [point.lat, point.lng] },
      updatedAt: new Date(),
    })
    .where(eq(markets.key, row.key));
  revalidateMarkets();
  return {};
}

const rateField = z.number().nonnegative("Rates can't be negative").optional();
const ratesSchema = z.object({
  photo: rateField,
  photoDrone: rateField,
  video: rateField,
  drone: rateField,
});

const shooterInputSchema = z.object({
  /** Present = update that shooter; absent = add a new one. */
  id: z.uuid().optional(),
  name: z.string().trim().min(1, "The shooter needs a name").optional(),
  label: z.string().trim().nullish(),
  phone: z.string().trim().nullish(),
  email: z
    .string()
    .trim()
    .nullish()
    .refine((v) => !v || EMAIL_RE.test(v), "That doesn't look like an email address"),
  notes: z.string().trim().nullish(),
  /** markets.key, or null for a shooter not placed in one yet. */
  marketKey: z.string().trim().nullish(),
  role: z.enum(["main", "backup"]).optional(),
  lat: latSchema.nullish(),
  lng: lngSchema.nullish(),
  /** Where they're based, geocoded when lat/lng aren't given. */
  homeAddress: z.string().trim().nullish(),
  freeMinutes: z.number().int().nonnegative().optional(),
  drivePerHour: z.number().int().nonnegative().nullish(),
  /** Flat travel fee by town; keys are lowercased on save. */
  travelFees: z.record(z.string(), z.number().int().nonnegative()).optional(),
  /** Farthest one-way drive in minutes; null = no limit. */
  maxMinutes: z.number().int().positive().nullish(),
  /** 1 = their listings go out first; 2 after every tier-1 shooter's, … */
  outreachTier: z.number().int().positive().optional(),
  style: z.enum(["hdr", "flambient"]).optional(),
  rates: ratesSchema.optional(),
  active: z.boolean().optional(),
  w9OnFile: z.boolean().optional(),
  contractSigned: z.boolean().optional(),
});

export type ShooterInput = z.input<typeof shooterInputSchema>;

/** Whole dollars only, unknown keys dropped (schema ShooterRates). */
function cleanRates(rates: Partial<ShooterRates> | null | undefined): ShooterRates {
  const out: ShooterRates = {};
  for (const key of ["photo", "photoDrone", "video", "drone"] as const) {
    const value = rates?.[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) out[key] = Math.round(value);
  }
  return out;
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "23505";
}

/**
 * Adds or updates a shooter (one photographer Lukas subcontracts to). The name
 * is unique across the table because a shooter's pay and 1099 add up per row;
 * clearing the market key unplaces them without losing their history.
 */
export async function saveShooter(input: ShooterInput): Promise<{ error?: string }> {
  const parsed = shooterInputSchema.safeParse(input);
  if (!parsed.success) return { error: firstError(parsed.error) };
  const s = parsed.data;

  const [existing] = s.id ? await db.select().from(shooters).where(eq(shooters.id, s.id)) : [];
  if (s.id && !existing) return { error: "No shooter with that id" };
  if (!existing && !s.name) return { error: "The shooter needs a name" };

  // The name is the key everything else (pay, 1099) hangs off, so catch a
  // clash here rather than letting the unique index throw at the user.
  if (s.name) {
    const clashes = await db
      .select({ id: shooters.id })
      .from(shooters)
      .where(sql`lower(${shooters.name}) = ${s.name.toLowerCase()}`);
    if (clashes.some((row) => row.id !== existing?.id)) {
      return { error: `A shooter named ${s.name} is already on file.` };
    }
  }

  let marketState: string | null = null;
  if (s.marketKey) {
    const [market] = await db
      .select({ state: markets.state })
      .from(markets)
      .where(eq(markets.key, s.marketKey));
    if (!market) return { error: `No market with the key "${s.marketKey}"` };
    marketState = market.state;
  }

  let lat = s.lat === undefined ? (existing?.lat ?? null) : s.lat;
  let lng = s.lng === undefined ? (existing?.lng ?? null) : s.lng;
  if (s.homeAddress && (lat == null || lng == null)) {
    const point = await geocodeAddress({ street: s.homeAddress, state: marketState });
    if (!point) return { error: `Couldn't find "${s.homeAddress}". Enter the latitude and longitude instead.` };
    lat = point.lat;
    lng = point.lng;
  }

  const values = compact({
    name: s.name,
    label: s.label === undefined ? undefined : text(s.label),
    phone: s.phone === undefined ? undefined : s.phone ? normalizePhone(s.phone) : null,
    email: s.email === undefined ? undefined : s.email ? s.email.toLowerCase() : null,
    notes: s.notes === undefined ? undefined : text(s.notes),
    marketKey: s.marketKey === undefined ? undefined : text(s.marketKey),
    role: s.role,
    lat,
    lng,
    freeMinutes: s.freeMinutes,
    drivePerHour: s.drivePerHour,
    travelFees:
      s.travelFees === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(s.travelFees)
              .map(([town, fee]) => [town.trim().toLowerCase(), fee] as const)
              .filter(([town]) => town)
          ),
    maxMinutes: s.maxMinutes,
    outreachTier: s.outreachTier,
    style: s.style,
    rates: s.rates === undefined ? undefined : cleanRates(s.rates),
    active: s.active,
    w9OnFile: s.w9OnFile,
    contractSigned: s.contractSigned,
  });

  try {
    if (existing) {
      await db.update(shooters).set(values).where(eq(shooters.id, existing.id));
    } else {
      await db.insert(shooters).values({
        ...values,
        name: s.name!,
        freeMinutes: s.freeMinutes ?? 60,
        role: s.role ?? "main",
        rates: cleanRates(s.rates),
        active: s.active ?? true,
        w9OnFile: s.w9OnFile ?? false,
        contractSigned: s.contractSigned ?? false,
      });
    }
  } catch (err) {
    if (isUniqueViolation(err)) return { error: `A shooter named ${s.name ?? ""} is already on file.` };
    throw err;
  }

  revalidateMarkets();
  revalidatePath("/booked");
  revalidatePath("/finances");
  return {};
}

// ---------------------------------------------------------------------------
// The one-market page (/markets/[key]) and the "+ New market" dialog.

/** Time zone by state for a new market; anything unlisted gets Pacific (edit it after). */
const STATE_TIME_ZONES: Record<string, string> = {
  OR: "America/Los_Angeles", WA: "America/Los_Angeles", CA: "America/Los_Angeles", NV: "America/Los_Angeles",
  ID: "America/Boise", MT: "America/Denver", WY: "America/Denver", UT: "America/Denver", CO: "America/Denver",
  NM: "America/Denver", AZ: "America/Phoenix", TX: "America/Chicago", OK: "America/Chicago", KS: "America/Chicago",
  NE: "America/Chicago", SD: "America/Chicago", ND: "America/Chicago", MN: "America/Chicago", IA: "America/Chicago",
  MO: "America/Chicago", AR: "America/Chicago", LA: "America/Chicago", WI: "America/Chicago", IL: "America/Chicago",
  MS: "America/Chicago", AL: "America/Chicago", TN: "America/Chicago", AK: "America/Anchorage", HI: "Pacific/Honolulu",
};

/** The state markets default to (agent-page portfolio flags differ outside it). */
const HOME_STATE = "OR";

function slugKey(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

const newMarketSchema = z.object({
  label: z.string().trim().min(1, "Give the market a label"),
  baseName: z.string().trim().min(1, "Enter the base town"),
  state: stateSchema,
  radiusMiles: z.number().positive("Radius must be more than 0").default(30),
  pricingTemplate: z.string().trim().min(1).default("standard"),
  areaCodes: z.array(z.string().trim().regex(/^\d{3}$/, "Area codes are three digits")).default([]),
  /** imessage_lines.id to serve this market, or null. */
  lineId: z.uuid().nullish(),
});

export type NewMarketInput = z.input<typeof newMarketSchema>;

/**
 * Creates a shooter market from the six-field dialog; everything else inherits
 * (wording from the base town, status testing, 1 job a week). Redirects to the
 * new market's page on success.
 */
export async function createMarket(input: NewMarketInput): Promise<{ error?: string }> {
  const parsed = newMarketSchema.safeParse(input);
  if (!parsed.success) return { error: firstError(parsed.error) };
  const m = parsed.data;
  const key = slugKey(m.label);
  if (!key) return { error: "The label needs at least one letter or digit" };

  const [clash] = await db.select({ key: markets.key }).from(markets).where(eq(markets.key, key));
  if (clash) return { error: `A market with the key "${key}" already exists.` };

  const point = await geocodeTown(m.baseName, m.state);
  if (!point) return { error: `Couldn't find ${m.baseName}, ${m.state}. Check the spelling.` };

  let phone: string | null = null;
  if (m.lineId) {
    const [line] = await db.select({ phone: imessageLines.phone }).from(imessageLines).where(eq(imessageLines.id, m.lineId));
    if (!line) return { error: "That phone line no longer exists" };
    phone = line.phone;
  }

  const name = m.baseName;
  await db.insert(markets).values({
    key,
    label: m.label,
    kind: "shooter",
    status: "testing",
    state: m.state,
    timeZone: STATE_TIME_ZONES[m.state] ?? "America/Los_Angeles",
    base: { name, ...point },
    cities: { [name.toLowerCase()]: [point.lat, point.lng] },
    pointArea: { radiusMiles: m.radiusMiles },
    areaCodes: m.areaCodes,
    drive: DEFAULT_DRIVE,
    areaPhrase: `in the ${name} area`,
    portfolioArea: `the ${name} area`,
    pageLocation: `${name}, ${m.state}`,
    vcardCity: name,
    jobsPerWeek: 1,
    pricingTemplate: m.pricingTemplate,
    phone,
    portfolio: { streetOnly: m.state !== HOME_STATE, showTourOfHomes: m.state === "OR" },
  });
  if (m.lineId) {
    await db.update(imessageLines).set({ marketKey: key }).where(eq(imessageLines.id, m.lineId));
  }
  revalidateMarkets();
  redirect(`/markets/${key}`);
}

const optText = z.string().trim().nullish();

const marketPatchSchema = z.object({
  // Header
  label: z.string().trim().min(1, "Give the market a label").optional(),
  status: statusSchema.optional(),
  state: stateSchema.optional(),
  states: z.array(stateSchema).optional(),
  timeZone: timeZoneSchema.optional(),
  base: z.object({ name: z.string().trim().min(1), lat: latSchema, lng: lngSchema }).nullish(),
  radiusMiles: z.number().positive("Radius must be more than 0").nullish(),
  launchedAt: z.iso.datetime({ offset: true }).nullish(),
  notes: optText,
  // Area
  cities: z.record(z.string().min(1), z.tuple([latSchema, lngSchema])).optional(),
  areaCodes: z.array(z.string().trim().regex(/^\d{3}$/, "Area codes are three digits")).optional(),
  areaPhrase: optText,
  townPhrases: z.record(z.string(), z.string()).optional(),
  portfolioArea: optText,
  pageLocation: optText,
  vcardCity: optText,
  vcardNote: optText,
  subRegions: z
    .array(z.object({ name: z.string().trim().min(1), towns: z.array(z.string().trim().min(1)), areaPhrase: z.string().trim().optional() }))
    .optional(),
  areaSlug: z
    .string()
    .trim()
    .regex(/^[a-z0-9-]*$/, "Area slug: lowercase letters, digits and dashes")
    .nullish(),
  areaPage: z
    .object({
      title: z.string().trim().optional(),
      description: z.string().trim().optional(),
      intro: z.string().trim().optional(),
      region: z.string().trim().optional(),
      towns: z.array(z.string().trim().min(1)).optional(),
    })
    .nullish(),
  // Pricing
  pricingTemplate: z.string().trim().min(1).optional(),
  prices: z.record(z.string(), z.number().nonnegative("Prices can't be negative")).optional(),
  // Phones (the market's public numbers)
  phone: optText,
  websitePhone: optText,
  // Outreach
  jobsPerWeek: z.number().nonnegative("Jobs a week can't be negative").optional(),
  outreach: z
    .object({
      coldTextsPerWeek: z.number().nonnegative().optional(),
      priceFloor: z.number().nonnegative().optional(),
      assignedMediaBrokers: z.array(z.string().trim().min(1)).optional(),
    })
    .optional(),
});

export type MarketPatch = z.input<typeof marketPatchSchema>;

/** Writes whatever fields a market-page section's Edit dialog sends. */
export async function updateMarketDetail(key: string, patch: MarketPatch): Promise<{ error?: string }> {
  const parsed = marketPatchSchema.safeParse(patch);
  if (!parsed.success) return { error: firstError(parsed.error) };
  const p = parsed.data;

  const [row] = await db.select().from(markets).where(eq(markets.key, key));
  if (!row) return { error: "No market with that key" };

  if (p.pricingTemplate && p.pricingTemplate !== "standard") {
    const [t] = await db.select({ key: pricingTemplates.key }).from(pricingTemplates).where(eq(pricingTemplates.key, p.pricingTemplate));
    if (!t) return { error: `No pricing template "${p.pricingTemplate}"` };
  }

  const now = new Date();
  let killedAt: Date | null | undefined;
  let launchedAt: Date | null | undefined =
    p.launchedAt === undefined ? undefined : p.launchedAt === null ? null : new Date(p.launchedAt);
  if (p.status && p.status !== row.status) {
    killedAt = p.status === "killed" ? now : null;
    if (launchedAt === undefined && !row.launchedAt && (p.status === "testing" || p.status === "active")) launchedAt = now;
  }

  // Stored E.164 ("+19168204640"), as imessage_lines.phone is.
  const phoneOf = (v: string | null | undefined) => {
    if (v === undefined) return undefined;
    const digits = (v ?? "").replace(/\D/g, "").replace(/^1(\d{10})$/, "$1");
    if (!digits) return null;
    return digits.length === 10 ? `+1${digits}` : v!.trim();
  };

  await db
    .update(markets)
    .set(
      compact({
        label: p.label,
        status: p.status,
        killedAt,
        launchedAt,
        state: p.state,
        states: p.states,
        timeZone: p.timeZone,
        base: p.base === undefined ? undefined : p.base,
        pointArea:
          p.radiusMiles === undefined
            ? undefined
            : p.radiusMiles === null
              ? null
              : { ...(row.pointArea ?? {}), radiusMiles: p.radiusMiles },
        notes: p.notes === undefined ? undefined : text(p.notes),
        cities: p.cities === undefined ? undefined : lowercaseCities(p.cities),
        areaCodes: p.areaCodes,
        areaPhrase: p.areaPhrase === undefined ? undefined : text(p.areaPhrase),
        townPhrases: p.townPhrases === undefined ? undefined : cleanTownPhrases(p.townPhrases),
        portfolioArea: p.portfolioArea === undefined ? undefined : text(p.portfolioArea),
        pageLocation: p.pageLocation === undefined ? undefined : text(p.pageLocation),
        vcardCity: p.vcardCity === undefined ? undefined : text(p.vcardCity),
        vcardNote: p.vcardNote === undefined ? undefined : text(p.vcardNote),
        subRegions: p.subRegions?.map((r) => ({
          name: r.name,
          towns: r.towns.map((t) => t.toLowerCase()),
          ...(r.areaPhrase ? { areaPhrase: r.areaPhrase } : {}),
        })),
        areaSlug: p.areaSlug === undefined ? undefined : text(p.areaSlug),
        areaPage: p.areaPage === undefined ? undefined : p.areaPage,
        pricingTemplate: p.pricingTemplate,
        prices: p.prices === undefined ? undefined : cleanPortfolioPrices(p.prices as Partial<PortfolioPrices>),
        phone: phoneOf(p.phone),
        websitePhone: phoneOf(p.websitePhone),
        jobsPerWeek: p.jobsPerWeek,
        outreach: p.outreach === undefined ? undefined : { ...(row.outreach ?? {}), ...p.outreach },
        updatedAt: now,
      })
    )
    .where(eq(markets.key, key));
  revalidateMarkets();
  return {};
}

/** Drops one price override so the market falls back to its template. */
export async function resetMarketPrice(key: string, priceKey: string): Promise<{ error?: string }> {
  const [row] = await db.select({ prices: markets.prices }).from(markets).where(eq(markets.key, key));
  if (!row) return { error: "No market with that key" };
  const next = { ...(row.prices ?? {}) } as Record<string, unknown>;
  delete next[priceKey];
  await db
    .update(markets)
    .set({ prices: cleanPortfolioPrices(next as Partial<PortfolioPrices>), updatedAt: new Date() })
    .where(eq(markets.key, key));
  revalidateMarkets();
  return {};
}

const linePatchSchema = z.object({
  marketKey: z.string().trim().nullish(),
  label: optText,
  kind: z.enum(["imessage_bridge", "iphone", "personal"]).optional(),
  deviceLabel: optText,
  appleId: optText,
  autoSend: z.boolean().optional(),
  dailyCap: z.number().int().nonnegative().optional(),
  sendDays: z.array(z.number().int().min(0).max(6)).optional(),
  sendStartMinute: z.number().int().min(0).max(1440).optional(),
  sendEndMinute: z.number().int().min(0).max(1440).optional(),
  timeZone: timeZoneSchema.optional(),
  /** Only clearing is allowed here; the bridge sets it. */
  pausedReason: z.null().optional(),
});

export type LinePatch = z.input<typeof linePatchSchema>;

/** Edits one phone line's settings (never its token or send state). */
export async function updateLine(id: string, patch: LinePatch): Promise<{ error?: string }> {
  const parsed = linePatchSchema.safeParse(patch);
  if (!parsed.success) return { error: firstError(parsed.error) };
  const p = parsed.data;
  if (p.sendStartMinute != null && p.sendEndMinute != null && p.sendEndMinute <= p.sendStartMinute) {
    return { error: "The send window must end after it starts" };
  }
  if (p.marketKey) {
    const [m] = await db.select({ key: markets.key }).from(markets).where(eq(markets.key, p.marketKey));
    if (!m) return { error: `No market with the key "${p.marketKey}"` };
  }
  const result = await db
    .update(imessageLines)
    .set(
      compact({
        marketKey: p.marketKey === undefined ? undefined : text(p.marketKey),
        label: p.label === undefined ? undefined : text(p.label),
        kind: p.kind,
        deviceLabel: p.deviceLabel === undefined ? undefined : text(p.deviceLabel),
        appleId: p.appleId === undefined ? undefined : text(p.appleId),
        autoSend: p.autoSend,
        dailyCap: p.dailyCap,
        sendDays: p.sendDays,
        sendStartMinute: p.sendStartMinute,
        sendEndMinute: p.sendEndMinute,
        timeZone: p.timeZone,
        pausedReason: p.pausedReason,
      })
    )
    .where(eq(imessageLines.id, id))
    .returning({ id: imessageLines.id });
  if (result.length === 0) return { error: "No line with that id" };
  revalidateMarkets();
  return {};
}
