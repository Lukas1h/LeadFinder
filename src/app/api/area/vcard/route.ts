import { lukasVcard } from "@/lib/agentVcard";
import { LUKAS_PHONE_971 } from "@/lib/lukasPhones";

/**
 * The main site's "Save contact" (lukashahn.media forwards /api/area/* here):
 * Lukas's card with no market, the 971 number (never the personal 541 on the
 * website), every area in its note.
 */
export function GET() {
  return new Response(lukasVcard(null, LUKAS_PHONE_971, "Oregon\\, SW Washington\\, Sacramento & Southern California."), {
    headers: {
      "Content-Type": "text/vcard; charset=utf-8",
      "Content-Disposition": 'inline; filename="Lukas Hahn Photographer.vcf"',
      "Cache-Control": "public, max-age=300",
    },
  });
}
