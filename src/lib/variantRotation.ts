import { sql } from "drizzle-orm";
import { db } from "@/db";

/** One enabled variant's place in the rotation. */
export interface RotationEntry {
  /** Sends since its group's rotation last restarted. */
  sent: number;
  /** Its share of the group's sends, relative to the others' weights. */
  weight: number;
}

/**
 * Where every enabled variant stands in the A/B rotation; pass it to
 * `pickNextVariant`. Only sends since the variant's group (same template, same
 * market) last changed count: a variant was added or restored, or a weight or
 * market was edited (`rotation_since`). So a change takes its share from the
 * next send on instead of first catching up on the others' history (Lukas,
 * 2026-12-01: Portland E against Portland A's 74 sends). The A/B stats still
 * count every send.
 */
export async function rotationSendCounts(): Promise<Map<string, RotationEntry>> {
  const result = await db.execute(sql`
    with g as (
      select preset_id, coalesce(market, '') as m, max(coalesce(rotation_since, created_at)) as since
      from message_preset_variants
      where enabled and archived_at is null
      group by 1, 2
    )
    select v.id, v.weight, count(s.id)::int as n
    from message_preset_variants v
    join g on g.preset_id = v.preset_id and g.m = coalesce(v.market, '')
    left join message_sends s on s.variant_id = v.id and s.sent_at >= g.since
    where v.enabled and v.archived_at is null
    group by v.id, v.weight
  `);
  return new Map(
    (result.rows as { id: string; weight: number; n: number }[]).map((r) => [
      r.id,
      { sent: Number(r.n), weight: Number(r.weight) },
    ])
  );
}

/**
 * The variant that goes out next: the one furthest behind its weighted share
 * of the group's sends, ties by label. Equal weights are plain least-sent;
 * A–D at 0.25 and E at 1 go E A E B C E D E.
 */
export function pickNextVariant<T extends { label: string }>(
  group: T[],
  rotation: Map<string, RotationEntry>,
  idOf: (variant: T) => string
): T | null {
  const entries = group.map((variant) => ({ variant, ...(rotation.get(idOf(variant)) ?? { sent: 0, weight: 1 }) }));
  const totalSent = entries.reduce((sum, e) => sum + e.sent, 0);
  const totalWeight = entries.reduce((sum, e) => sum + e.weight, 0);
  const behind = (e: (typeof entries)[number]) => ((totalSent + 1) * e.weight) / totalWeight - e.sent;
  entries.sort((a, b) => {
    const diff = behind(b) - behind(a);
    // Weights like 0.1 don't add up exactly, so near-equal is a tie.
    return Math.abs(diff) > 1e-9 ? diff : a.variant.label.localeCompare(b.variant.label);
  });
  return entries[0]?.variant ?? null;
}
