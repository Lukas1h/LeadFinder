// Dashboard, JSON API, and the WDA / MJPEG proxies.
//
// Listens on every config.bindIps entry (localhost + Tailscale). A bind that
// fails — Tailscale not up yet at boot — is retried every 30 s and never stops
// the other addresses. No auth: bind to localhost/Tailscale only, per SPEC.

import { readFile, realpath, stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WEB_DIR = path.join(HERE, "..", "web");
const RETRY_MS = 30_000;
const WDA_TIMEOUT_MS = 60_000;
const JSON_BODY_LIMIT = 64 * 1024;
const DEFAULT_MJPEG_TYPE = "multipart/x-mixed-replace; boundary=--BoundaryString";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};

const ACTION_METHODS = {
  "restart-wda": "restartWda",
  resign: "resign",
  "restart-bridge": "restartBridge",
  "bt-connect": "btConnect",
  "pair-bluetooth": "pairBluetooth",
  "show-notifications": "showNotifications",
  "sms-sync": "smsSync",
  pause: "pause",
  resume: "resume",
};

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
]);

const silent = {
  info() {},
  warn() {},
  error() {},
};

function sendJson(res, status, body) {
  const text = `${JSON.stringify(body)}\n`;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
  });
  res.end(text);
}

function sendText(res, status, text, contentType = "text/plain; charset=utf-8") {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
  });
  res.end(text);
}

function errorText(err, max = 300) {
  return String(err?.message ?? err ?? "unknown error").split("\n")[0].slice(0, max);
}

function readBody(req, limit = JSON_BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function filteredHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  return out;
}

function findPhone(ctx, phoneId) {
  return (ctx?.state?.phones ?? []).find((phone) => phone.id === phoneId) ?? null;
}

/**
 * @param {object} ctx shared hub ctx
 * @param {{actions?: object}} options dashboard actions, injected by hub.mjs
 * @returns {{start: () => Promise<void>, stop: () => Promise<void>, port: number|null, urls: string[]}}
 */
export function createServer(ctx, { actions = {} } = {}) {
  const log = ctx?.log ?? silent;
  const config = ctx?.config ?? {};
  const webDir = path.resolve(ctx.webDir || DEFAULT_WEB_DIR);
  const ips = Array.isArray(config.bindIps) && config.bindIps.length > 0 ? config.bindIps : ["127.0.0.1"];

  /** ip → listening http.Server */
  const servers = new Map();
  /** ip → retry timer */
  const retryTimers = new Map();
  let stopping = false;
  let boundPort = null;
  let listenPort = Number.isInteger(config.port) ? config.port : 8790;

  async function serveStatic(res, relative, method = "GET") {
    let decoded;
    try {
      decoded = decodeURIComponent(relative);
    } catch {
      return sendJson(res, 400, { ok: false, error: "bad path" });
    }
    if (!decoded || decoded.includes("\0")) {
      return sendJson(res, 404, { ok: false, error: "not found" });
    }

    // `..` (plain or percent-encoded, forward or back slash) never resolves
    // into a file; the resolve+prefix check below is the second line.
    const parts = decoded.split(/[\\/]+/).filter(Boolean);
    if (parts.some((part) => part === "." || part === "..")) {
      return sendJson(res, 404, { ok: false, error: "not found" });
    }

    const target = path.resolve(webDir, decoded);
    if (target !== webDir && !target.startsWith(webDir + path.sep)) {
      return sendJson(res, 404, { ok: false, error: "not found" });
    }

    let real;
    let realDir;
    try {
      realDir = await realpath(webDir);
      real = await realpath(target);
    } catch {
      return sendJson(res, 404, { ok: false, error: "not found" });
    }
    if (!real.startsWith(realDir + path.sep)) {
      return sendJson(res, 404, { ok: false, error: "not found" });
    }

    let info;
    try {
      info = await stat(real);
    } catch {
      return sendJson(res, 404, { ok: false, error: "not found" });
    }
    if (!info.isFile()) return sendJson(res, 404, { ok: false, error: "not found" });

    let body;
    try {
      body = await readFile(real);
    } catch {
      return sendJson(res, 404, { ok: false, error: "not found" });
    }

    res.writeHead(200, {
      "Content-Type": MIME[path.extname(real).toLowerCase()] ?? "application/octet-stream",
      "Content-Length": body.length,
      "Cache-Control": "no-cache",
    });
    if (method === "HEAD") res.end();
    else res.end(body);
  }

  function proxyWda(req, res, phoneId, rest, search) {
    const phone = findPhone(ctx, phoneId);
    if (!phone) return sendJson(res, 404, { ok: false, error: "unknown phone" });

    const port = Number(phone.wda?.wdaPort ?? phone.wdaPort ?? 0);
    if (!Number.isInteger(port) || port <= 0) {
      return sendJson(res, 502, { ok: false, error: "phone has no wdaPort" });
    }

    const upstreamPath = `/${rest || ""}${search || ""}`;
    const headers = filteredHeaders(req.headers);
    delete headers.host;

    const upstream = http.request(
      {
        host: "127.0.0.1",
        port,
        path: upstreamPath,
        method: req.method,
        headers,
        timeout: WDA_TIMEOUT_MS,
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, filteredHeaders(up.headers));
        up.pipe(res);
        up.on("error", () => res.destroy());
      },
    );

    upstream.on("timeout", () => upstream.destroy(new Error("upstream timeout")));
    upstream.on("error", (err) => {
      if (!res.headersSent) {
        sendJson(res, 502, { ok: false, error: `wda proxy: ${errorText(err)}` });
      } else {
        res.destroy();
      }
    });
    res.on("close", () => {
      if (!upstream.writableEnded) upstream.destroy();
    });
    req.pipe(upstream);
  }

  function proxyStream(req, res, phoneId) {
    const phone = findPhone(ctx, phoneId);
    if (!phone) return sendJson(res, 404, { ok: false, error: "unknown phone" });

    const port = Number(phone.wda?.mjpegPort ?? phone.mjpegPort ?? 0);
    if (!Number.isInteger(port) || port <= 0) {
      return sendJson(res, 502, { ok: false, error: "phone has no mjpegPort" });
    }

    const upstream = http.get(
      {
        host: "127.0.0.1",
        port,
        path: "/",
        headers: { Accept: req.headers.accept || "*/*" },
      },
      (up) => {
        if (res.headersSent) {
          up.destroy();
          return;
        }
        const status = up.statusCode === 200 ? 200 : up.statusCode || 502;
        res.writeHead(status, {
          // The old per-phone server.py forwarded WDA's own boundary; keep it
          // when the camera sends one, otherwise use WDA's default.
          "Content-Type": up.headers["content-type"] || DEFAULT_MJPEG_TYPE,
          "Cache-Control": "no-cache",
          Connection: "close",
          Pragma: "no-cache",
        });
        res.flushHeaders?.();
        up.pipe(res);
        up.on("error", () => res.destroy());
      },
    );

    upstream.on("error", (err) => {
      if (!res.headersSent) {
        sendJson(res, 502, { ok: false, error: `mjpeg proxy: ${errorText(err)}` });
      } else {
        res.destroy();
      }
    });
    // Client disconnect (dashboard tab closed / camera rotated away) closes the
    // upstream socket so WDA is not left streaming to nobody.
    res.on("close", () => upstream.destroy());
  }

  async function handle(req, res) {
    const method = req.method || "GET";
    let url;
    try {
      url = new URL(req.url || "/", "http://hub.local");
    } catch {
      return sendJson(res, 400, { ok: false, error: "bad request" });
    }
    const pathname = url.pathname;

    // ANY /p/:id/wda/* → WDA on 127.0.0.1:<wdaPort>
    const wdaMatch = pathname.match(/^\/p\/([^/]+)\/wda(?:\/(.*))?$/);
    if (wdaMatch) {
      let id;
      try {
        id = decodeURIComponent(wdaMatch[1]);
      } catch {
        return sendJson(res, 400, { ok: false, error: "bad phone id" });
      }
      return proxyWda(req, res, id, wdaMatch[2] ?? "", url.search);
    }

    if (method === "GET" || method === "HEAD") {
      const streamMatch = pathname.match(/^\/p\/([^/]+)\/stream$/);
      if (streamMatch && method === "GET") {
        let id;
        try {
          id = decodeURIComponent(streamMatch[1]);
        } catch {
          return sendJson(res, 400, { ok: false, error: "bad phone id" });
        }
        return proxyStream(req, res, id);
      }

      if (pathname === "/api/state") {
        // Marks the dashboard active for the next report's wantQueues.
        const now = Date.now();
        ctx.lastDashboardAt = now;
        if (ctx.dashboard && typeof ctx.dashboard === "object") ctx.dashboard.lastAt = now;
        return sendJson(res, 200, ctx.state ?? {});
      }

      // GET /p/:id/ → that phone's own WebDriverAgent control page (web/control.html;
      // LeadFinder's "Control phone" button). Its relative URLs hit the proxies above.
      const controlMatch = pathname.match(/^\/p\/([^/]+)(\/?)$/);
      if (controlMatch) {
        if (!controlMatch[2]) {
          res.writeHead(301, { Location: `${pathname}/${url.search}` });
          return res.end();
        }
        return serveStatic(res, "control.html", method);
      }

      if (pathname === "/") return serveStatic(res, "index.html", method);
      if (pathname === "/index.html" || pathname === "/app.js" || pathname === "/style.css") {
        return serveStatic(res, pathname.slice(1), method);
      }
      if (pathname.startsWith("/web/")) {
        return serveStatic(res, pathname.slice("/web/".length), method);
      }
    }

    if (method === "POST") {
      const actionMatch = pathname.match(/^\/api\/phones\/([^/]+)\/([a-z-]+)$/);
      if (actionMatch) {
        const actionName = ACTION_METHODS[actionMatch[2]];
        if (!actionName) return sendJson(res, 404, { ok: false, error: "not found" });

        let id;
        try {
          id = decodeURIComponent(actionMatch[1]);
        } catch {
          return sendJson(res, 400, { ok: false, error: "bad phone id" });
        }
        req.resume();

        const fn = actions[actionName];
        if (typeof fn !== "function") {
          return sendJson(res, 200, { ok: false, error: "action not available" });
        }
        let result;
        try {
          result = await fn(id);
        } catch (err) {
          result = { ok: false, error: errorText(err) };
        }
        const body = result && typeof result === "object" ? { ...result } : { ok: true };
        body.ok = body.ok !== false;
        if (body.error) body.error = String(body.error).slice(0, 500);
        return sendJson(res, 200, body);
      }

      if (pathname === "/api/adopt") {
        let body;
        try {
          body = JSON.parse(await readBody(req));
        } catch (err) {
          const tooLarge = errorText(err) === "body too large";
          return sendJson(res, tooLarge ? 413 : 400, { ok: false, error: tooLarge ? "body too large" : "invalid JSON" });
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return sendJson(res, 400, { ok: false, error: "invalid JSON" });
        }
        if (typeof actions.adopt !== "function") {
          return sendJson(res, 200, { ok: false, error: "action not available" });
        }
        let result;
        try {
          result = await actions.adopt(body);
        } catch (err) {
          result = { ok: false, error: errorText(err) };
        }
        const response = result && typeof result === "object" ? { ...result } : { ok: true };
        response.ok = response.ok !== false;
        if (response.error) response.error = String(response.error).slice(0, 500);
        return sendJson(res, 200, response);
      }
    }

    return sendJson(res, 404, { ok: false, error: "not found" });
  }

  function requestHandler(req, res) {
    handle(req, res).catch((err) => {
      log.error(`http: ${req.method} ${req.url}: ${errorText(err)}`);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: "internal error" });
      else res.destroy();
    });
  }

  function scheduleRetry(ip) {
    if (stopping || retryTimers.has(ip)) return;
    const timer = setTimeout(() => {
      retryTimers.delete(ip);
      if (!stopping) void bind(ip);
    }, RETRY_MS);
    retryTimers.set(ip, timer);
  }

  function bind(ip) {
    return new Promise((resolve) => {
      const server = http.createServer(requestHandler);
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };

      server.on("clientError", (err, socket) => {
        try {
          socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
        } catch {
          // socket already gone
        }
      });

      server.on("error", (err) => {
        if (stopping) return finish(null);
        log.warn(
          `http: cannot listen on ${ip}:${listenPort} (${err?.code || errorText(err)}); retrying in 30 s`,
        );
        try {
          server.close();
        } catch {
          // not listening
        }
        if (servers.get(ip) === server) servers.delete(ip);
        scheduleRetry(ip);
        finish(null);
      });

      server.once("listening", () => {
        if (stopping) {
          try {
            server.close();
          } catch {
            // already closed
          }
          finish(null);
          return;
        }
        const address = server.address();
        const actual = address && typeof address === "object" ? address.port : listenPort;
        if (boundPort === null) boundPort = actual;
        // port 0 (tests) must give every bind IP the same effective port.
        if (listenPort === 0) listenPort = actual;
        servers.set(ip, server);
        log.info(`http: listening on http://${ip}:${actual}`);
        finish(server);
      });

      try {
        server.listen(listenPort, ip);
      } catch (err) {
        log.warn(`http: cannot listen on ${ip}:${listenPort} (${errorText(err)}); retrying in 30 s`);
        scheduleRetry(ip);
        finish(null);
      }
    });
  }

  async function start() {
    // Sequential so a port-0 bind can share its assigned port with the rest.
    for (const ip of ips) {
      await bind(ip);
    }
  }

  async function stop() {
    stopping = true;
    for (const timer of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear();

    const closing = [];
    for (const server of servers.values()) {
      closing.push(
        new Promise((resolve) => {
          try {
            server.closeAllConnections?.();
          } catch {
            // ignore
          }
          try {
            server.close(() => resolve());
          } catch {
            resolve();
          }
        }),
      );
    }
    servers.clear();
    await Promise.all(closing);
  }

  return {
    start,
    stop,
    get port() {
      return boundPort;
    },
    get urls() {
      return [...servers.keys()].map((ip) => `http://${ip}:${boundPort ?? listenPort}`);
    },
  };
}
