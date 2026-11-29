/**
 * Public Google Drive links, without OAuth or an API key.
 *
 * A shooter shares a folder ("anyone with the link"), and the importer needs
 * the files in the job's Dropbox folder (src/lib/mediaImport.ts). Drive has
 * no unauthenticated API for that, so this reads the same public pages the
 * Drive web app uses: `embeddedfolderview` for a folder's list (it includes
 * subfolders and every file, not just the first page) and the download
 * endpoint for the bytes, including the virus-scan confirmation big files
 * get. The pages are undocumented, so parsing stays deliberately tolerant.
 */

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

const FOLDER_PAGE = (id: string) => `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(id)}#list`;
const FILE_PAGE = (id: string) => `https://drive.google.com/file/d/${encodeURIComponent(id)}/view`;

/** The public direct-download URL for a Drive file; Dropbox's save_url can fetch this directly. */
export function googleDriveDirectUrl(id: string): string {
  return `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&authuser=0`;
}

/** Same cap as the Dropbox lister, so one link can't queue an unbounded import. */
const MAX_FILES = 5000;
const MAX_DEPTH = 12;

export interface GoogleDriveFile {
  /** Drive's file id — the importer downloads by id. */
  id: string;
  /** Path relative to the shared folder, including subfolder names. */
  path: string;
  /** Drive's folder listing doesn't include sizes; learned when downloading. */
  size: number | null;
}

export interface GoogleDriveListing {
  /** The shared folder/file's name, for the notification text. */
  name: string | null;
  files: GoogleDriveFile[];
}

/** The id and kind in a Drive link, or null when it isn't one we can read. */
export function parseGoogleDriveLink(raw: string): { id: string; kind: "file" | "folder" } | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== "drive.google.com" && host !== "docs.google.com") return null;

  const file = url.pathname.match(/\/file\/d\/([A-Za-z0-9_-]{10,})/);
  if (file) return { id: file[1], kind: "file" };
  const folder =
    url.pathname.match(/\/drive\/(?:u\/\d+\/)?folders\/([A-Za-z0-9_-]{10,})/) ??
    url.pathname.match(/\/folders\/([A-Za-z0-9_-]{10,})/);
  if (folder) return { id: folder[1], kind: "folder" };

  const id = url.searchParams.get("id");
  if (id && /^[A-Za-z0-9_-]{10,}$/.test(id)) return { id, kind: "file" };
  return null;
}

/**
 * Every file under a public Drive folder (subfolders too), or the one file a
 * file link points at. Throws a readable error for private links; the upload
 * page shows it to the shooter.
 */
export async function listGoogleDriveFiles(url: string): Promise<GoogleDriveListing> {
  const parsed = parseGoogleDriveLink(url);
  if (!parsed) throw new Error("That isn't a Google Drive file or folder link");

  if (parsed.kind === "file") {
    const name = await googleDriveFileName(parsed.id);
    return { name, files: [{ id: parsed.id, path: name ?? `drive-file-${parsed.id}`, size: null }] };
  }

  const files: GoogleDriveFile[] = [];
  const seen = new Set<string>();
  const stack: { id: string; rel: string; depth: number }[] = [{ id: parsed.id, rel: "", depth: 0 }];
  let rootName: string | null = null;

  while (stack.length > 0) {
    const { id, rel, depth } = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);

    const html = await fetchDrivePage(FOLDER_PAGE(id));
    if (!rootName) rootName = pageTitle(html);
    if (!html.includes("flip-entries") && /ServiceLogin|accounts\.google\.com\/ServiceLogin/i.test(html)) {
      throw new Error("That Google Drive link isn't shared publicly");
    }
    if (!html.includes("flip-entries")) throw new Error("Couldn't open that Google Drive folder");

    for (const entry of folderEntries(html)) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.kind === "folder") {
        if (depth < MAX_DEPTH) stack.push({ id: entry.id, rel: path, depth: depth + 1 });
      } else {
        files.push({ id: entry.id, path, size: null });
        if (files.length > MAX_FILES) throw new Error(`That link has more than ${MAX_FILES} files`);
      }
    }
  }
  return { name: rootName, files };
}

interface FolderEntry {
  id: string;
  name: string;
  kind: "file" | "folder";
}

/**
 * The public folder page's list markup: one `<div class="flip-entry">` per
 * item, each with an anchor to the file/folder and a title div. Pull the id
 * and title out together so a page with other anchors doesn't mix them up.
 */
function folderEntries(html: string): FolderEntry[] {
  const entryRe =
    /<a href="(https:\/\/drive\.google\.com\/[^"]+)"[^>]*>[\s\S]*?<div class="flip-entry-title">([\s\S]*?)<\/div>/g;
  const entries: FolderEntry[] = [];
  for (const match of html.matchAll(entryRe)) {
    const href = match[1];
    const name = cleanName(stripTags(decodeHtml(match[2])));
    if (!name) continue;
    const file = href.match(/\/file\/d\/([A-Za-z0-9_-]{10,})/);
    if (file) {
      entries.push({ id: file[1], name, kind: "file" });
      continue;
    }
    const folder = href.match(/\/folders\/([A-Za-z0-9_-]{10,})/);
    if (folder) entries.push({ id: folder[1], name, kind: "folder" });
  }
  return entries;
}

/**
 * One public file's bytes, streamed, plus its real filename and size when
 * Drive sends them. Large files get a confirmation page first; that token
 * (and the cookie it came with) is replayed once.
 */
export async function openGoogleDriveFile(
  id: string,
  options?: { start?: number; signal?: AbortSignal }
): Promise<{ response: Response; filename: string; size: number | null }> {
  // `start`: resume a copy part-way (206 = honoured, 200 = whole file sent).
  const range: Record<string, string> = options?.start ? { Range: `bytes=${options.start}-` } : {};
  const first = await fetch(googleDriveDirectUrl(id), {
    headers: { "User-Agent": USER_AGENT, ...range },
    redirect: "follow",
    cache: "no-store",
    signal: options?.signal,
  });
  if (!first.ok) {
    await first.body?.cancel().catch(() => {});
    throw new Error(`Google Drive returned ${first.status}`);
  }
  if (first.headers.get("content-disposition")) return downloadResult(first, id);

  const html = await first.text();
  if (/quota exceeded|too many users have viewed or downloaded/i.test(html)) {
    throw new Error("Google Drive is limiting downloads of that file right now");
  }
  if (/ServiceLogin|accounts\.google\.com\/ServiceLogin/i.test(html) && !/confirm=/i.test(html)) {
    throw new Error("That Google Drive file isn't shared publicly");
  }

  const confirm =
    html.match(/confirm=([0-9A-Za-z_-]+)/i)?.[1] ??
    html.match(/name="confirm"\s+value="([^"]+)"/i)?.[1] ??
    "t";
  const uuid = html.match(/name="uuid"\s+value="([^"]+)"/i)?.[1] ?? "";
  const cookies = setCookies(first);
  const retryUrl = new URL(googleDriveDirectUrl(id));
  retryUrl.searchParams.set("confirm", confirm);
  if (uuid) retryUrl.searchParams.set("uuid", uuid);

  const retry = await fetch(retryUrl, {
    headers: { "User-Agent": USER_AGENT, ...range, ...(cookies ? { Cookie: cookies } : {}) },
    redirect: "follow",
    cache: "no-store",
    signal: options?.signal,
  });
  if (!retry.ok) throw new Error(`Google Drive returned ${retry.status}`);
  if (!retry.headers.get("content-disposition")) {
    const text = await retry.text();
    if (/quota exceeded|too many users/i.test(text)) {
      throw new Error("Google Drive is limiting downloads of that file right now");
    }
    throw new Error("Google Drive wouldn't start the download — make sure the file is shared with anyone with the link");
  }
  return downloadResult(retry, id);
}

function downloadResult(response: Response, id: string): { response: Response; filename: string; size: number | null } {
  const disposition = response.headers.get("content-disposition") ?? "";
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  const plain = /filename="?([^";]+)"?/i.exec(disposition);
  const filename = cleanName(utf8 ? decodeUri(utf8[1]) : plain ? decodeUri(plain[1]) : `drive-file-${id}`);
  const length = response.headers.get("content-length");
  const size = length && /^\d+$/.test(length) ? Number(length) : null;
  return { response, filename: filename || `drive-file-${id}`, size };
}

/** The file's name from its public drive.google.com page, or null when Drive won't show one. */
async function googleDriveFileName(id: string): Promise<string | null> {
  try {
    const html = await fetchDrivePage(FILE_PAGE(id));
    const title = pageTitle(html);
    if (!title) return null;
    const name = cleanName(title.replace(/\s*-\s*Google (Drive|Docs|Sheets|Slides)$/i, ""));
    if (!name || /^Google Drive$/i.test(name) || /sign in/i.test(name)) return null;
    return name;
  } catch {
    return null;
  }
}

async function fetchDrivePage(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, "Accept-Language": "en-US,en;q=0.9" },
    redirect: "follow",
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Google Drive returned ${res.status}`);
  return res.text();
}

function pageTitle(html: string): string | null {
  const match = html.match(/<title>([\s\S]*?)<\/title>/i);
  if (!match) return null;
  const title = cleanName(stripTags(decodeHtml(match[1])));
  return title || null;
}

/** A filename safe enough to put in a Dropbox path; the importer's safeRelativePath does the rest. */
function cleanName(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
}

function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, "");
}

function decodeHtml(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num: string) => String.fromCodePoint(Number(num)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function decodeUri(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function setCookies(response: Response): string {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const cookies = headers.getSetCookie?.() ?? (headers.get("set-cookie") ? [headers.get("set-cookie")!] : []);
  return cookies
    .map((cookie) => cookie.split(";")[0])
    .filter(Boolean)
    .join("; ");
}
