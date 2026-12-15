import { lukasVcard } from "@/lib/agentVcard";
import { LUKAS_PHONE_541 } from "@/lib/lukasPhones";

/**
 * The main site's "Save contact" (lukashahn.media forwards /api/area/* here):
 * Lukas's card with no market, the 541 number (the 971 line can't send since
 * 2026-12-15), every area in its note.
 */
export function GET() {
  return new Response(lukasVcard(null, LUKAS_PHONE_541, "Oregon\\, SW Washington\\, Sacramento & Southern California."), {
    headers: {
      "Content-Type": "text/vcard; charset=utf-8",
      "Content-Disposition": 'inline; filename="Lukas Hahn Photographer.vcf"',
      "Cache-Control": "public, max-age=300",
    },
  });
}
