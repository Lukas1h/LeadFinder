import type { PortfolioPrices } from "@/lib/portfolioPrices";
import { formatPrice } from "@/lib/portfolioPrices";
import { resolveMenu, SERVICE_LABELS, type PricingMenu } from "@/lib/pricingMenu";

export const PRICING_SHEET_FILENAME = "Hahn Media Pricing Sheet.pdf";

const QR_URL =
  "https://api.qrserver.com/v1/create-qr-code/?size=300x300&margin=0&data=" +
  encodeURIComponent("https://lukashahn.art/real-estate");

/**
 * Full HTML document for the sheet. Uses prices.listingPackage (headline when > 0), prices.photo, prices.zillow3d (add-on when > 0), prices.drone (add-on), prices.video, prices.socialEdit (add-on), prices.fullPackage.
 * `featured` = the "Featured in the Eugene Tour of Homes" line: Oregon markets only, it means nothing
 * out of state (Lukas, 2026-11-26). `phone` = the number in the footer, as printed
 * ("(916) 820-4640"); out-of-state markets use theirs (lib/lukasPhones.ts).
 */
export function pricingSheetHtml(
  prices: PortfolioPrices,
  { featured = true, phone = "(541) 430-3372", menu = null }: { featured?: boolean; phone?: string; menu?: PricingMenu | null } = {}
): string {
  const resolved = resolveMenu(prices, menu);
  if (resolved) return menuSheetHtml(resolved, { featured, phone });
  const row = (label: string, price: string, sub = false) => `
    <div class="row${sub ? " sub" : ""}">
      <span class="label">${label}</span><span class="leader"></span><span class="price">${price}</span>
    </div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Hahn Media Pricing</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;500;600&family=Noto+Serif:wght@600;700&display=swap" rel="stylesheet">
<style>
  @page { size: Letter; margin: 0; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 8.5in; height: 11in; background: #fff; }
  body { font-family: "Outfit", sans-serif; color: #181A1C; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .page { position: relative; width: 8.5in; height: 11in; overflow: hidden; padding: 0 36px; }
  .serif { font-family: "Noto Serif", Georgia, serif; }
  .wordmark { text-align: center; font-family: "Noto Serif", Georgia, serif; font-weight: 700; font-size: 98px; line-height: 1; letter-spacing: -0.5px; padding-top: 34px; }
  .tagline { text-align: center; font-size: 17px; font-weight: 400; letter-spacing: 0.62em; margin-right: -0.62em; color: #595A5C; margin-top: 14px; }
  .featured { text-align: center; font-size: 12px; font-weight: 500; letter-spacing: 0.1em; color: #995000; margin-top: 26px; }
  .featured i { display: inline-block; width: 5px; height: 5px; background: #D4822A; vertical-align: middle; margin: 0 10px 2px; }
  .section { font-size: 11px; font-weight: 600; letter-spacing: 0.2em; color: #995000; margin-top: 36px; }
  .row { display: flex; align-items: baseline; margin-top: 20px; }
  .row .label { font-size: 18.5px; font-weight: 400; }
  .row .leader { flex: 1; border-bottom: 1.5px solid #DADBDC; margin: 0 14px; transform: translateY(-2px); }
  .row .price { font-family: "Noto Serif", Georgia, serif; font-weight: 700; font-size: 22px; }
  .row .label .incl { font-size: 14.5px; color: #595A5C; }
  .row.sub { margin-top: 10px; padding-left: 22px; }
  .row.sub .label { font-size: 14px; color: #595A5C; font-weight: 400; }
  .row.sub .leader { border-bottom-width: 1px; }
  .row.sub .price { font-family: "Outfit", sans-serif; font-size: 14px; font-weight: 500; color: #995000; }
  .group + .group { margin-top: 18px; }
  .package { margin-top: 26px; background: #F7F2EF; border-left: 3px solid #D4822A; padding: 14px 22px 24px 21px; }
  .package .row { margin-top: 14px; }
  .package .row .label { font-weight: 600; font-size: 18.5px; }
  .package .row .price { color: #D4822A; font-size: 28px; }
  .package p { font-size: 13px; color: #595A5C; margin-top: 10px; }
  .info { display: flex; gap: 14px; margin-top: 36px; }
  .info div { flex: 1; background: #F7F2EF; padding: 16px 20px 20px; font-size: 14px; line-height: 1.65; }
  .cta { text-align: center; font-family: "Noto Serif", Georgia, serif; font-weight: 700; font-size: 18px; color: #D4822A; margin-top: 36px; }
  .footer { position: absolute; left: 36px; right: 36px; top: 878px; border-top: 1.5px solid #DADBDC; padding-top: 26px; }
  .footer .name { font-size: 16px; font-weight: 600; }
  .footer .co { font-size: 13.5px; color: #595A5C; margin-top: 6px; }
  .footer .lines { font-size: 13.5px; line-height: 1.65; margin-top: 12px; }
  .footer .lines .web { color: #995000; }
  .footer img { position: absolute; right: 0; top: 52px; width: 88px; height: 88px; }
</style>
</head>
<body>
<div class="page">
  <div class="wordmark">Hahn Media</div>
  <div class="tagline">REAL ESTATE PHOTO &amp; VIDEO</div>
  ${featured ? `<div class="featured"><i></i>FEATURED IN THE EUGENE TOUR OF HOMES<i></i></div>` : ""}
  <div class="section">PRICING</div>
  <div class="group">
    ${
      prices.listingPackage > 0
        ? row(`Listing Package <span class="incl">&mdash; Interior &amp; Exterior Photos, Zillow 3D Tour &amp; Floor Plan</span>`, formatPrice(prices.listingPackage)) +
          row("Photos Only", formatPrice(prices.photo))
        : row("Interior &amp; Exterior Photography", formatPrice(prices.photo))
    }
    ${prices.zillow3d > 0 ? row("Add Zillow 3D Tour + Floor Plan", formatPrice(prices.zillow3d, true), true) : ""}
    ${row("Add Aerial Drone Photography", formatPrice(prices.drone, true), true)}
  </div>
  <div class="group">
    ${row("Cinematic Walkthrough Video", formatPrice(prices.video))}
    ${row("Add Social Media Edit", formatPrice(prices.socialEdit, true), true)}
  </div>
  <div class="package">
    ${row("The Full Package", formatPrice(prices.fullPackage))}
    <p>Photography &amp; walkthrough video, including drone and social media edit.</p>
  </div>
  <div class="info">
    <div>Photos delivered in 24 hours.</div>
    <div>Every shoot guaranteed. If you are not happy with the images, I reshoot at no cost.</div>
  </div>
  <div class="cta">Reach out to book your shoot.</div>
  <div class="footer">
    <div class="name">Lukas Hahn</div>
    <div class="co">Hahn Media</div>
    <div class="lines">
      <div>${phone}</div>
      <div>lukas@lukashahn.art</div>
      <div class="web">lukashahn.art/real-estate</div>
    </div>
    <img src="${QR_URL}" alt="">
  </div>
</div>
</body>
</html>`;
}

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The sheet for a market with packages (lib/pricingMenu.ts): packages, photos only, add-ons, notes; same frame and footer as the classic sheet. */
function menuSheetHtml(menu: NonNullable<ReturnType<typeof resolveMenu>>, { featured, phone }: { featured: boolean; phone: string }): string {
  const row = (label: string, price: string, sub = false, incl = "") => `
    <div class="row${sub ? " sub" : ""}">
      <span class="label">${label}</span><span class="leader"></span><span class="price">${price}</span>
    </div>${incl ? `<div class="incl">${incl}</div>` : ""}`;
  const pkgs = menu.packages
    .map((p) => {
      const items = p.includes.filter((s) => !(s === "floorPlan" && p.includes.includes("zillow3d"))).map((s) => esc(SERVICE_LABELS[s]));
      const incl = items.join(" &middot; ") + (p.partsTotal > p.price ? ` <span class="save">Save ${formatPrice(p.partsTotal - p.price)}</span>` : "");
      const r = row(esc(p.name), formatPrice(p.price), false, incl);
      return p.featured ? `<div class="package"><div class="badge">MOST BOOKED</div>${r}</div>` : `<div class="pkg">${r}</div>`;
    })
    .join("");
  const addOns = menu.addOns
    .map((a) => row(esc(a.name), a.unit === "per image" ? `${formatPrice(a.price)} / image` : formatPrice(a.price, true), true))
    .join("");
  const notes = menu.notes.map((n) => `<p>${esc(n)}</p>`).join("");
  // Room above the footer (top: 878px): 4 packages + 7 add-ons + a note still fit the info boxes; more drops them.
  const showInfo = menu.packages.length + Math.ceil(menu.addOns.length / 2) + menu.notes.length <= 9;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Hahn Media Pricing</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;500;600&family=Noto+Serif:wght@600;700&display=swap" rel="stylesheet">
<style>
  @page { size: Letter; margin: 0; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 8.5in; height: 11in; background: #fff; }
  body { font-family: "Outfit", sans-serif; color: #181A1C; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .page { position: relative; width: 8.5in; height: 11in; overflow: hidden; padding: 0 36px; }
  .wordmark { text-align: center; font-family: "Noto Serif", Georgia, serif; font-weight: 700; font-size: 84px; line-height: 1; letter-spacing: -0.5px; padding-top: 30px; }
  .tagline { text-align: center; font-size: 16px; font-weight: 400; letter-spacing: 0.62em; margin-right: -0.62em; color: #595A5C; margin-top: 12px; }
  .featured { text-align: center; font-size: 12px; font-weight: 500; letter-spacing: 0.1em; color: #995000; margin-top: 18px; }
  .featured i { display: inline-block; width: 5px; height: 5px; background: #D4822A; vertical-align: middle; margin: 0 10px 2px; }
  .section { font-size: 11px; font-weight: 600; letter-spacing: 0.2em; color: #995000; margin-top: 26px; }
  .row { display: flex; align-items: baseline; }
  .row .label { font-size: 17.5px; font-weight: 600; }
  .row .leader { flex: 1; border-bottom: 1.5px solid #DADBDC; margin: 0 14px; transform: translateY(-2px); }
  .row .price { font-family: "Noto Serif", Georgia, serif; font-weight: 700; font-size: 21px; }
  .incl { font-size: 12.5px; color: #595A5C; margin-top: 3px; }
  .incl .save { color: #995000; font-weight: 600; margin-left: 6px; }
  .pkg { margin-top: 12px; padding: 0 22px 0 24px; }
  .package { position: relative; margin-top: 14px; background: #F7F2EF; border-left: 3px solid #D4822A; padding: 10px 22px 10px 21px; }
  .package .badge { font-size: 9.5px; font-weight: 600; letter-spacing: 0.2em; color: #D4822A; margin-bottom: 3px; }
  .package .row .price { color: #D4822A; font-size: 25px; }
  .photos { margin-top: 14px; padding: 0 22px 0 24px; }
  .photos .row .label { font-weight: 400; }
  .addons { display: grid; grid-template-columns: 1fr 1fr; column-gap: 30px; }
  .row.sub { margin-top: 9px; }
  .row.sub .label { font-size: 14px; color: #595A5C; font-weight: 400; }
  .row.sub .leader { border-bottom-width: 1px; margin: 0 10px; }
  .row.sub .price { font-family: "Outfit", sans-serif; font-size: 14px; font-weight: 500; color: #995000; white-space: nowrap; }
  .notes { margin-top: 16px; font-size: 11.5px; color: #595A5C; line-height: 1.5; }
  .info { display: flex; gap: 14px; margin-top: 20px; }
  .info div { flex: 1; background: #F7F2EF; padding: 12px 18px 14px; font-size: 13px; line-height: 1.55; }
  .cta { text-align: center; font-family: "Noto Serif", Georgia, serif; font-weight: 700; font-size: 18px; color: #D4822A; margin-top: 20px; }
  .footer { position: absolute; left: 36px; right: 36px; top: 878px; border-top: 1.5px solid #DADBDC; padding-top: 26px; }
  .footer .name { font-size: 16px; font-weight: 600; }
  .footer .co { font-size: 13.5px; color: #595A5C; margin-top: 6px; }
  .footer .lines { font-size: 13.5px; line-height: 1.65; margin-top: 12px; }
  .footer .lines .web { color: #995000; }
  .footer img { position: absolute; right: 0; top: 52px; width: 88px; height: 88px; }
</style>
</head>
<body>
<div class="page">
  <div class="wordmark">Hahn Media</div>
  <div class="tagline">REAL ESTATE PHOTO &amp; VIDEO</div>
  ${featured ? `<div class="featured"><i></i>FEATURED IN THE EUGENE TOUR OF HOMES<i></i></div>` : ""}
  <div class="section">PACKAGES</div>
  ${pkgs}
  <div class="photos">${row("Photos only", formatPrice(menu.photos))}</div>
  ${addOns ? `<div class="section">ADD-ONS</div><div class="addons">${addOns}</div>` : ""}
  ${notes ? `<div class="notes">${notes}</div>` : ""}
  ${
    showInfo
      ? `<div class="info">
    <div>Photos delivered next morning.</div>
    <div>Every shoot guaranteed. If you are not happy with the images, we reshoot at no cost.</div>
  </div>`
      : ""
  }
  <div class="cta">Reach out to book your shoot.</div>
  <div class="footer">
    <div class="name">Lukas Hahn</div>
    <div class="co">Hahn Media</div>
    <div class="lines">
      <div>${phone}</div>
      <div>lukas@lukashahn.art</div>
      <div class="web">lukashahn.art/real-estate</div>
    </div>
    <img src="${QR_URL}" alt="">
  </div>
</div>
</body>
</html>`;
}
