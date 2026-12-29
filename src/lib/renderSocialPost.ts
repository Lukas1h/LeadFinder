import { existsSync } from "node:fs";
import type { Browser } from "puppeteer-core";

/**
 * Renders one social-kit post to a JPEG with headless Chrome.
 *
 * The templates (see ~/Developer/ReVideo/social/README.md) expose
 * `window.postReady` and `window.updatePost({ text, agent })`. We load the
 * template's public URL, wait for it to be ready, apply the agent's words and
 * agent details, then screenshot the post.
 */

export interface RenderSocialPost {
  /** Template file name inside the templates folder, e.g. "5-open-house.html". */
  template: string;
  width: number;
  height: number;
}

/** Agent details passed to the template. Null/undefined keys are omitted. */
export interface RenderSocialAgent {
  name?: string | null;
  phone?: string | null;
  brokerage?: string | null;
  license?: string | null;
  headshot?: string | null;
  logo?: string | null;
}

export interface RenderSocialPostInput {
  /** Public URL of the templates folder, ending in "/". */
  templateBaseUrl: string;
  post: RenderSocialPost;
  /** Words to change; anything left out keeps kit.json's value. */
  text?: Record<string, string>;
  /** Agent details; only non-null keys are passed to the template. */
  agent?: RenderSocialAgent | null;
}

/**
 * The template rejected the changes (for example "The text is too long for
 * this post"). Callers should show `error.message` to the person (HTTP 422).
 */
export class RenderPostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RenderPostError";
  }
}

// One browser per warm instance. A new page per render keeps renders
// independent while avoiding a Chrome launch on every download.
let browserPromise: Promise<Browser> | undefined;

function launchBrowser(): Promise<Browser> {
  if (process.env.VERCEL) {
    // Serverless: puppeteer-core + @sparticuz/chromium. Imported dynamically so
    // neither is bundled / required for local renders.
    return (async () => {
      const [{ default: puppeteer }, { default: chromium }] = await Promise.all([
        import("puppeteer-core"),
        import("@sparticuz/chromium"),
      ]);
      chromium.setGraphicsMode = false;
      const browser = await puppeteer.launch({
        args: await puppeteer.defaultArgs({ args: chromium.args, headless: "shell" }),
        executablePath: await chromium.executablePath(),
        headless: "shell",
      });
      return browser as unknown as Browser;
    })();
  }

  // Local dev / scripts: the existing puppeteer devDependency (bundled Chrome).
  return (async () => {
    const puppeteer = (await import("puppeteer")).default;
    try {
      const browser = await puppeteer.launch({ headless: true });
      return browser as unknown as Browser;
    } catch (err) {
      // On a Mac with Chrome installed but no puppeteer-managed download,
      // fall back to the system Chrome.
      const systemChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
      if (process.platform === "darwin" && !process.env.PUPPETEER_EXECUTABLE_PATH && existsSync(systemChrome)) {
        const browser = await puppeteer.launch({ headless: true, executablePath: systemChrome });
        return browser as unknown as Browser;
      }
      throw err;
    }
  })();
}

function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    browserPromise = launchBrowser()
      .then((browser) => {
        browser.on("disconnected", () => {
          browserPromise = undefined;
        });
        return browser;
      })
      .catch((err) => {
        // Don't cache a failed launch; the next request can try again.
        browserPromise = undefined;
        throw err;
      });
  }
  return browserPromise;
}

/** Pulls the template's message out of a Puppeteer evaluation error. */
function templateErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const firstLine = raw.split("\n")[0].trim();
  const message = firstLine
    .replace(/^page\.evaluate:\s*/i, "")
    .replace(/^(?:[A-Za-z_$][\w$]*)?Error:\s*/, "")
    .trim();
  return message || firstLine || raw;
}

export async function renderSocialPost({
  templateBaseUrl,
  post,
  text,
  agent,
}: RenderSocialPostInput): Promise<Buffer> {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    await page.setViewport({ width: post.width, height: post.height, deviceScaleFactor: 1 });
    await page.goto(`${templateBaseUrl}${post.template}`, {
      waitUntil: "networkidle0",
      timeout: 30_000,
    });

    const agentChanges: Record<string, string> = {};
    for (const [key, value] of Object.entries(agent ?? {})) {
      if (value != null) agentChanges[key] = value;
    }
    const changes: { text?: Record<string, string>; agent?: Record<string, string> } = {};
    if (text && Object.keys(text).length) changes.text = text;
    if (Object.keys(agentChanges).length) changes.agent = agentChanges;

    try {
      await page.evaluate(async (changes) => {
        const w = window as unknown as {
          postReady: Promise<unknown>;
          updatePost: (changes: unknown) => Promise<unknown>;
        };
        await w.postReady;
        await w.updatePost(changes);
      }, changes);
    } catch (err) {
      throw new RenderPostError(templateErrorMessage(err));
    }

    // Clip to the post itself (the viewport is already its exact size).
    const element = await page.$(".post");
    const box = element ? await element.boundingBox() : null;
    const screenshot = await page.screenshot({
      type: "jpeg",
      quality: 92,
      ...(box && box.width > 0 && box.height > 0
        ? { clip: { x: box.x, y: box.y, width: box.width, height: box.height } }
        : {}),
    });
    return Buffer.from(screenshot);
  } finally {
    await page.close().catch(() => {});
  }
}
