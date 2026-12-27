// Tests for the Meta link-preview crawler rule (src/lib/metaPreview.ts), on
// sessions recorded in production. No DB.
// Run: npx tsx scripts/meta-preview.test.mts
import assert from "node:assert/strict";
import { hasFbclid, isMetaIp, isMetaLinkPreview } from "../src/lib/metaPreview";

const ANDROID_K = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36";
const WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36";
const IG_IOS =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 27_2_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/24B156 Instagram 460.0.0.34.63 (iPhone18,2; iOS 27_2_1; en_US; en; scale=3.00; 1320x2868; IABMV/1; 1144609474) NW/3 Safari/604.1";
const IG_ANDROID =
  "Mozilla/5.0 (Linux; Android 14; Pixel 7 Build/UQ1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/159.0.0.0 Mobile Safari/537.36 Instagram 360.0.0.30.109 Android (34/14; 420dpi; 1080x2400; Google; Pixel 7; panther; panther; en_US; 672535977)";
const FB_IOS = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/500.0.0.0;FBBV/1]";
const SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0.1 Mobile/15E148 Safari/604.1";

assert.equal(hasFbclid("https://www.lukashahn.media/portfolio/nbp?fbclid=IwZXh0"), true);
assert.equal(hasFbclid("https://www.lukashahn.media/portfolio/nbp?a=1&fbclid=x"), true);
assert.equal(hasFbclid("https://www.lukashahn.media/portfolio/nbp"), false);
assert.equal(hasFbclid(null), false);

assert.equal(isMetaIp("31.13.127.62"), true);
assert.equal(isMetaIp("66.220.149.31"), true);
assert.equal(isMetaIp("173.252.127.37"), true);
assert.equal(isMetaIp("173.252.95.112"), true);
assert.equal(isMetaIp("2a03:2880:f00d::1"), true);
assert.equal(isMetaIp("52.13.63.25"), false); // AWS
assert.equal(isMetaIp("174.227.15.17"), false);
assert.equal(isMetaIp("garbage"), false);

// The crawler sessions on record — all must be caught.
const crawler = [
  { slug: "jvu", ip: "173.252.127.37", city: "Forest City", screen: "412x915", ua: ANDROID_K },
  { slug: "jwu", ip: "173.252.127.37", city: "Forest City", screen: "2000x2000", ua: WIN },
  { slug: "nbp", ip: "52.13.63.25", city: "Boardman", screen: "412x915", ua: ANDROID_K },
  { slug: "nbp", ip: "31.13.127.62", city: "Clonee", screen: "412x915", ua: ANDROID_K },
  { slug: "dxv", ip: "66.220.149.31", city: "Prineville", screen: "412x915", ua: ANDROID_K },
  { slug: "oya", ip: "34.220.210.185", city: "Boardman", screen: "412x915", ua: ANDROID_K },
  { slug: "oya", ip: "173.252.95.112", city: "Altoona", screen: "412x915", ua: ANDROID_K },
];
for (const c of crawler) {
  assert.equal(isMetaLinkPreview({ fbclid: true, userAgent: c.ua, ip: c.ip, city: c.city, screen: c.screen }), true, `${c.slug} ${c.city}`);
  // The page render has no screen — still caught on IP or town.
  assert.equal(isMetaLinkPreview({ fbclid: true, userAgent: c.ua, ip: c.ip, city: c.city }), true, `${c.slug} ${c.city} page`);
}

// Real people — none may be dropped.
const real = [
  // fbclid alone (e.g. a tap in Instagram opened in Chrome) from a normal network.
  { fbclid: true, userAgent: ANDROID_K, ip: "174.227.15.17", city: "Hillsboro", screen: "412x915" },
  // Instagram's in-app browser, even from a Meta-looking network or datacenter town.
  { fbclid: true, userAgent: IG_IOS, ip: "35.149.170.31", city: "Roseburg", screen: "440x956" },
  { fbclid: true, userAgent: IG_ANDROID, ip: "52.13.63.25", city: "Boardman", screen: "412x915" },
  { fbclid: true, userAgent: IG_IOS, ip: "31.13.127.62", city: "Prineville" },
  { fbclid: true, userAgent: FB_IOS, ip: "173.252.127.37", city: "Forest City" },
  // No fbclid: thyme's real 156 s visit from an AWS IP in Boardman.
  { fbclid: false, userAgent: SAFARI, ip: "52.24.96.139", city: "Boardman", screen: "402x874" },
  { fbclid: false, userAgent: ANDROID_K, ip: "66.220.149.31", city: "Prineville", screen: "412x915" },
  { fbclid: false, userAgent: null, ip: null, city: null },
];
for (const r of real) assert.equal(isMetaLinkPreview(r), false, JSON.stringify(r));

console.log("meta-preview: all passed");
