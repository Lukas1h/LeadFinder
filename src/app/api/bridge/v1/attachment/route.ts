import { NextResponse } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { imessageFiles, imessageOutbox, messagePresetVariants } from "@/db/schema";
import { requireBridgeLine } from "@/lib/autoOutreach/bridgeAuth";
import { contentTypeFor } from "@/lib/attachments";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fileResponse(bytes: Uint8Array, contentType: string | null, name: string): Response {
  // A fresh ArrayBuffer (not a view) is the portable BodyInit here.
  const body = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(body).set(bytes);
  return new Response(body, {
    headers: {
      "Content-Type": contentType || contentTypeFor(name),
      "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(name)}`,
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": "private, max-age=300",
    },
  });
}

/**
 * GET /api/bridge/v1/attachment?outbox=<id>&i=<index>
 *
 * One file a claimed manual outbox row carries (the `attachments` array in the
 * `next` job). The row must belong to the calling line. Entries are either:
 *
 * - `{ fileId }` — a file Lukas attached on the iPhone (imessage_files); only
 *   that one row is selected, and the result route deletes it after the send.
 * - `{ presetId, name }` — a template attachment stored inline (base64) on the
 *   preset. Only the one requested file's bytes are selected: a template with
 *   ten photos is several megabytes, far too much to drag along per request
 *   (Neon transfer).
 */
export async function GET(req: Request) {
  const auth = await requireBridgeLine(req);
  if (auth instanceof Response) return auth;
  const line = auth;

  const params = new URL(req.url).searchParams;
  const outboxId = params.get("outbox")?.trim() ?? "";
  const indexParam = params.get("i")?.trim() ?? "";
  if (!UUID_RE.test(outboxId)) return NextResponse.json({ error: "outbox must be a uuid" }, { status: 400 });
  if (!/^\d+$/.test(indexParam)) return NextResponse.json({ error: "i must be a non-negative integer" }, { status: 400 });
  const index = Number(indexParam);

  const [row] = await db
    .select({
      id: imessageOutbox.id,
      attachments: imessageOutbox.attachments,
      variantId: imessageOutbox.variantId,
    })
    .from(imessageOutbox)
    .where(and(eq(imessageOutbox.id, outboxId), eq(imessageOutbox.lineId, line.id)))
    .limit(1);
  const meta = row?.attachments?.[index];
  if (!row || !meta) return NextResponse.json({ error: "not found" }, { status: 404 });

  // A file the iPhone uploaded with this text. Single-use: the result route
  // removes it once the bridge reports sent/failed.
  if (meta.fileId) {
    const [file] = await db
      .select({ name: imessageFiles.name, contentType: imessageFiles.contentType, data: imessageFiles.data })
      .from(imessageFiles)
      .where(and(eq(imessageFiles.id, meta.fileId), eq(imessageFiles.outboxId, row.id)))
      .limit(1);
    if (!file) return NextResponse.json({ error: "not found" }, { status: 404 });
    return fileResponse(new Uint8Array(file.data), meta.contentType || file.contentType, file.name);
  }

  const presetId = meta.presetId;
  if (!presetId) return NextResponse.json({ error: "not found" }, { status: 404 });

  // The names came from the send's market-filtered attachment list
  // (lib/attachments.ts attachmentsForMarket, via getSendDetail). A pricing
  // sheet can exist once per market under the same filename, so the variant's
  // market picks the right bytes: its tagged file, else the untagged one.
  const [variant] = row.variantId
    ? await db
        .select({ market: messagePresetVariants.market })
        .from(messagePresetVariants)
        .where(
          and(
            eq(messagePresetVariants.id, row.variantId),
            eq(messagePresetVariants.presetId, presetId)
          )
        )
    : [];
  const market = variant?.market ?? null;

  const result = market
    ? await db.execute(sql`
        select a->>'contentType' as content_type, a->>'content' as content
        from message_presets p, jsonb_array_elements(p.attachments) a
        where p.id = ${presetId}
          and a->>'filename' = ${meta.name}
          and (a->>'market' is null or a->>'market' = ${market})
        order by (a->>'market' = ${market}) desc
        limit 1
      `)
    : await db.execute(sql`
        select a->>'contentType' as content_type, a->>'content' as content
        from message_presets p, jsonb_array_elements(p.attachments) a
        where p.id = ${presetId}
          and a->>'filename' = ${meta.name}
          and a->>'market' is null
        limit 1
      `);

  const file = result.rows[0] as { content_type: string | null; content: string | null } | undefined;
  if (!file?.content) return NextResponse.json({ error: "not found" }, { status: 404 });

  return fileResponse(
    new Uint8Array(Buffer.from(file.content, "base64")),
    meta.contentType || file.content_type,
    meta.name
  );
}
