import { lukasVcard } from "@/lib/agentVcard";

/**
 * The main site's "Save contact" (lukashahn.media forwards /api/area/* here):
 * Lukas's card with no market, the 541 number, every area in its note.
 */
export function GET() {
  return new Response(lukasVcard(null, undefined, "Oregon\\, SW Washington & Sacramento."), {
    headers: {
      "Content-Type": "text/vcard; charset=utf-8",
      "Content-Disposition": 'inline; filename="Lukas Hahn Photographer.vcf"',
      "Cache-Control": "public, max-age=300",
    },
  });
}
