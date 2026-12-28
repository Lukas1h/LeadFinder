// Renders the launch-kit link preview card (1200x630 JPG) used as the default
// og:image for launch-kit portfolio links (src/app/portfolio/[slug]/page.tsx).
// Uses the real hahn__media McMillan render from Vercel Blob and the page's
// fonts/colors/phone mockup. Run: node scripts/make-launch-kit-og.mjs
import puppeteer from "puppeteer";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "public/agent-page/og/launch-kit.jpg");
const systemChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Noto+Serif:ital,wght@0,400;0,700;1,400&family=Outfit:wght@400;500;600&display=swap" rel="stylesheet">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 1200px; height: 630px; overflow: hidden; background: #ffffff; }
  body {
    font-family: "Outfit", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
    color: #181A1C;
    -webkit-font-smoothing: antialiased;
  }
  .canvas { position: relative; width: 1200px; height: 630px; background: #fff; overflow: hidden; }
  .left { position: absolute; left: 76px; top: 58px; width: 590px; }
  .brand-name {
    font-family: "Noto Serif", Georgia, serif;
    font-weight: 700;
    font-size: 34px;
    line-height: 1;
    letter-spacing: -0.025em;
  }
  .brand-sub {
    margin-top: 7px;
    font-weight: 500;
    font-size: 10.5px;
    letter-spacing: 0.3em;
    text-transform: uppercase;
    color: rgba(24,26,28,0.7);
  }
  .pill {
    display: inline-block;
    margin-top: 52px;
    border: 1px solid rgba(214,127,31,0.6);
    padding: 7px 13px 6px;
    font-weight: 500;
    font-size: 11.5px;
    line-height: 1;
    letter-spacing: 0.3em;
    text-transform: uppercase;
    color: #B8691A;
  }
  h1 {
    margin-top: 20px;
    font-family: "Noto Serif", Georgia, serif;
    font-weight: 700;
    font-size: 71px;
    line-height: 1.06;
    letter-spacing: -0.025em;
    color: #181A1C;
  }
  .sub {
    margin-top: 26px;
    max-width: 470px;
    font-weight: 400;
    font-size: 20.5px;
    line-height: 1.45;
    color: rgba(24,26,28,0.72);
  }
  .sub b { font-weight: 500; color: #181A1C; }
  .handle {
    position: absolute;
    left: 76px;
    bottom: 50px;
    font-size: 14px;
    font-weight: 500;
    color: rgba(24,26,28,0.52);
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .handle .dot { width: 5px; height: 5px; border-radius: 50%; background: #D67F1F; }

  .phone-wrap {
    position: absolute;
    left: 762px;
    top: 28px;
    width: 364px;
    height: 655px;
  }
  .phone {
    width: 364px;
    height: 655px;
    border-radius: 42px;
    border: 1px solid rgba(24,26,28,0.15);
    background: #181A1C;
    padding: 7px;
    box-shadow: 0 20px 50px rgba(0,0,0,0.18);
  }
  .screen {
    width: 100%;
    height: 100%;
    border-radius: 36px;
    background: #fff;
    overflow: hidden;
    color: #000;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Helvetica, Arial, sans-serif;
  }
  .status {
    height: 36px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12px 22px 4px;
    font-size: 12px;
    font-weight: 600;
  }
  .island { width: 76px; height: 22px; border-radius: 999px; background: #000; }
  .status-right { display: flex; align-items: center; gap: 4px; }
  .feed-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 12px 9px;
  }
  .ring {
    display: block;
    width: 31px; height: 31px; border-radius: 50%;
    background: conic-gradient(from 200deg, #FEDA75, #FA7E1E, #D62976, #962FBF, #4F5BD5, #FEDA75);
    padding: 1.5px;
    flex-shrink: 0;
  }
  .ring-inner { display: block; width: 100%; height: 100%; border-radius: 50%; background: #fff; padding: 1.5px; }
  .our-avatar {
    width: 100%; height: 100%; border-radius: 50%; background: #181A1C;
    display: flex; align-items: center; justify-content: center;
    color: #fff; font-family: "Noto Serif", Georgia, serif; font-weight: 700;
    font-size: 10.5px; letter-spacing: -0.02em;
  }
  .head-text { flex: 1; min-width: 0; line-height: 1.2; }
  .handle-line { font-size: 12px; font-weight: 600; }
  .place-line { font-size: 10.5px; }
  .dots { font-size: 15px; font-weight: 700; line-height: 1; letter-spacing: 0.5px; padding-right: 2px; }
  .post { position: relative; width: 100%; height: 435px; overflow: hidden; background: #E8E6E3; }
  .post img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
  .badge {
    position: absolute; top: 8px; right: 8px;
    background: rgba(18,18,18,0.7); color: #fff;
    border-radius: 999px; padding: 2px 8px;
    font-size: 9.5px; font-weight: 500; line-height: 1.3;
  }
  .actions {
    display: flex; align-items: center;
    padding: 9px 12px 5px;
    height: 35px;
  }
  .actions-left { display: flex; align-items: center; gap: 13px; }
  .dots-row { position: absolute; left: 50%; transform: translateX(-50%); display: flex; gap: 3px; }
  .dots-row span { width: 5px; height: 5px; border-radius: 50%; background: #A8A8A8; }
  .dots-row span.on { background: #0095F6; }
  .actions-wrap { position: relative; }
  .bookmark { margin-left: auto; display: flex; }
  .likes { padding: 2px 12px 0; font-size: 11.5px; line-height: 1.35; font-weight: 600; }
  .caption { padding: 3px 12px 0; font-size: 11.5px; line-height: 1.35; }
  .caption b { font-weight: 600; }
  .caption .more { color: #737373; font-weight: 400; }
  .comments { padding: 3px 12px 0; font-size: 11.5px; color: #737373; }
</style>
</head>
<body>
<div class="canvas">
  <div class="left">
    <div class="brand-name">Hahn Media</div>
    <div class="brand-sub">Real Estate Photo &amp; Video</div>
    <div class="pill">Free with every shoot</div>
    <h1>One booking.<br>Every post,<br>already made.</h1>
    <p class="sub">MLS-ready <b>photos, video, flyers</b><br>and a free social kit — captions written.</p>
  </div>
  <div class="handle"><span class="dot"></span>@hahn__media</div>

  <div class="phone-wrap">
    <div class="phone">
      <div class="screen">
        <div class="status">
          <span>9:41</span>
          <span class="island"></span>
          <span class="status-right">
            <svg viewBox="0 0 18 12" width="16" height="11" fill="currentColor" aria-hidden>
              <rect x="0" y="8" width="3" height="4" rx="0.7"/>
              <rect x="5" y="5.5" width="3" height="6.5" rx="0.7"/>
              <rect x="10" y="3" width="3" height="9" rx="0.7"/>
              <rect x="15" y="0" width="3" height="12" rx="0.7"/>
            </svg>
            <span style="position:relative;display:block;height:10px;width:21px;border:1px solid rgba(0,0,0,0.4);border-radius:3px;padding:1px;">
              <span style="display:block;width:100%;height:100%;background:#000;border-radius:1.5px;"></span>
            </span>
          </span>
        </div>
        <div class="feed-head">
          <span class="ring"><span class="ring-inner"><span class="our-avatar">HM</span></span></span>
          <div class="head-text">
            <div class="handle-line">hahn__media</div>
            <div class="place-line">Eugene, OR</div>
          </div>
          <span class="dots">•••</span>
        </div>
        <div class="post">
          <img src="https://tlsowjhy8o8pcgzv.public.blob.vercel-storage.com/agent-page/social/mcmillan/1-listed-1-cover.jpg" alt="">
          <span class="badge">1/5</span>
        </div>
        <div class="actions actions-wrap">
          <div class="actions-left">
            <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M16.8 3.5c-2 0-3.6 1.1-4.8 2.9-1.2-1.8-2.8-2.9-4.8-2.9C4.4 3.5 2.3 5.8 2.3 8.8c0 5.5 7.7 10.6 9.7 11.8 2-1.2 9.7-6.3 9.7-11.8 0-3-2.1-5.3-4.9-5.3Z"/></svg>
            <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20.7 16.7A9.5 9.5 0 1 0 17 20.3L21.5 21.5Z"/></svg>
            <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M22 3 9.2 10.1M22 3l-6.8 18-6-10.9L2 6.6Z"/></svg>
          </div>
          <div class="dots-row"><span class="on"></span><span></span><span></span><span></span><span></span></div>
          <span class="bookmark">
            <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M19.5 21 12 14.3 4.5 21V3.5h15Z"/></svg>
          </span>
        </div>
        <div class="likes">214 likes</div>
        <div class="caption"><b>hahn__media</b> Launch kit for 3460 McMillan St 🌲 Photos, reel and every post, free with the shoot. <span class="more">... more</span></div>
        <div class="comments">View all 11 comments</div>
      </div>
    </div>
  </div>
</div>
</body>
</html>
`;

const browser = await puppeteer.launch({
  headless: true,
  ...(existsSync(systemChrome) ? { executablePath: systemChrome } : {}),
});
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 630, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: "networkidle0", timeout: 60000 });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(
      [...document.images].map((img) =>
        img.complete ? Promise.resolve() : new Promise((r) => { img.onload = r; img.onerror = r; })
      )
    );
  });
  mkdirSync(path.dirname(out), { recursive: true });
  await page.screenshot({ path: out, type: "jpeg", quality: 92 });
  console.log("wrote", path.relative(root, out));
} finally {
  await browser.close();
}
