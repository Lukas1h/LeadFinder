import { getMarkets } from "@/lib/marketsData";
import { lukasVcard } from "@/lib/agentVcard";
import { resolveLukasPhone } from "@/lib/lukasPhones";
import { getAreaPage } from "@/lib/areaPages";

/** An area page's "Save contact" (src/app/area): the card a link for that area gives. */
export async function GET(_req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const page = await getAreaPage((await params).slug);
  if (!page) return new Response("Not found", { status: 404 });
  const mk = await getMarkets();
  const shooter = mk.shooterMarketForArea(page.area);
  const market = shooter ?? mk.get(mk.marketFor({ city: page.area }));
  const phone = resolveLukasPhone({ myPhone: null, agentPhone: null, marketKey: market?.key, marketState: market?.state, website: true, market, markets: mk });
  return new Response(lukasVcard(shooter, phone), {
    headers: {
      "Content-Type": "text/vcard; charset=utf-8",
      "Content-Disposition": 'inline; filename="Lukas Hahn Photographer.vcf"',
      "Cache-Control": "public, max-age=300",
    },
  });
}
