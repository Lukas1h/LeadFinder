import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";

import { createServer } from "../lib/http.mjs";

const silent = { info() {}, warn() {}, error() {} };

let root;
let webDir;
let wdaServer;
let mjpegServer;
let wdaPort;
let mjpegPort;
let app;
let port;
let dashboard;
let state;
let actions;
let actionCalls;
let adopted;
let upstreamRequests;
let upstreamSessionBody;

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function request(targetPort, { method = "GET", path: requestPath = "/", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: targetPort, method, path: requestPath, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "hub-http-"));
  webDir = path.join(root, "web");
  await mkdir(path.join(webDir, "sub"), { recursive: true });
  await writeFile(path.join(webDir, "index.html"), "<!doctype html><h1>dashboard</h1>");
  await writeFile(path.join(webDir, "control.html"), "<!doctype html><b>control</b>");
  await writeFile(path.join(webDir, "app.js"), "export const dashboard = true;\n");
  await writeFile(path.join(webDir, "sub", "x.css"), "body{color:red}\n");
  await writeFile(path.join(root, "hub-http-secret.txt"), "top secret\n");

  upstreamRequests = [];
  wdaServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      upstreamRequests.push({ method: req.method, url: req.url, body });
      if (req.url === "/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ value: { ready: true, ios: { ip: "10.0.0.5" } } }));
        return;
      }
      if (req.url === "/session" && req.method === "POST") {
        upstreamSessionBody = body;
        res.writeHead(200, { "Content-Type": "application/json", "X-Upstream": "yes" });
        res.end(JSON.stringify({ value: { sessionId: "abc" } }));
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("upstream says no");
    });
  });
  await listen(wdaServer);
  wdaPort = wdaServer.address().port;

  mjpegServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "multipart/x-mixed-replace; boundary=--BoundaryString" });
    res.write("--BoundaryString\r\nContent-Type: image/jpeg\r\n\r\n");
    res.end("jpeg-bytes-here\r\n--BoundaryString--\r\n");
  });
  await listen(mjpegServer);
  mjpegPort = mjpegServer.address().port;

  state = {
    version: "hub-1.0.0",
    phones: [{ id: "p1", label: "Phone 1", wda: { wdaPort, mjpegPort, state: "ready" } }],
    alerts: [],
  };
  dashboard = { lastAt: 0 };
  const ctx = {
    config: { bindIps: ["127.0.0.1"], port: 0 },
    state,
    log: silent,
    webDir,
    dashboard,
  };
  actionCalls = [];
  adopted = null;
  actions = {
    restartWda: async (id) => {
      actionCalls.push(["restartWda", id]);
      return { ok: true };
    },
    resign: async (id) => {
      actionCalls.push(["resign", id]);
      return { ok: true };
    },
    pause: async (id) => {
      actionCalls.push(["pause", id]);
      return { ok: false, error: "nope" };
    },
    adopt: async (body) => {
      adopted = body;
      return { ok: true, phone: { id: body.id, udid: body.udid } };
    },
  };
  app = createServer(ctx, { actions });
  await app.start();
  port = app.port;
  assert.ok(Number.isInteger(port) && port > 0);
});

after(async () => {
  await app?.stop();
  await close(wdaServer);
  await close(mjpegServer);
  await rm(root, { recursive: true, force: true });
});

test("/api/state returns the state and marks the dashboard active", async () => {
  const res = await request(port, { path: "/api/state" });

  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /application\/json/);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(JSON.parse(res.body).phones[0].id, "p1");
  assert.ok(dashboard.lastAt > 0);
});

test("static files come from web/ and index.html is served at /", async () => {
  const index = await request(port, { path: "/" });
  assert.equal(index.status, 200);
  assert.match(index.headers["content-type"], /text\/html/);
  assert.match(index.body, /dashboard/);

  const js = await request(port, { path: "/web/app.js" });
  assert.equal(js.status, 200);
  assert.match(js.headers["content-type"], /javascript/);

  const css = await request(port, { path: "/web/sub/x.css" });
  assert.equal(css.status, 200);
  assert.match(css.headers["content-type"], /text\/css/);
});

test("/p/:id/ serves the single-phone control page; /p/:id redirects to it", async () => {
  const page = await request(port, { path: "/p/phone-1/" });
  assert.equal(page.status, 200);
  assert.match(String(page.body), /control/);
  const bare = await request(port, { path: "/p/phone-1" });
  assert.equal(bare.status, 301);
  assert.equal(bare.headers.location, "/p/phone-1/");
});

test("directory traversal never leaves web/", async () => {
  for (const traversal of [
    "/web/../hub-http-secret.txt",
    "/web/../../hub-http-secret.txt",
    "/web/..%2fhub-http-secret.txt",
    "/web/%2e%2e%2fhub-http-secret.txt",
    "/web/%2e%2e/hub-http-secret.txt",
    "/web/app.js/../../hub-http-secret.txt",
  ]) {
    const res = await request(port, { path: traversal });
    assert.equal(res.status, 404, `${traversal} should be 404`);
    assert.doesNotMatch(res.body, /top secret/);
  }

  const fallback = await request(port, { path: "/does-not-exist" });
  assert.equal(fallback.status, 404);
});

test("WDA JSON proxy forwards GET and POST to the phone's wdaPort", async () => {
  const status = await request(port, { path: "/p/p1/wda/status" });
  assert.equal(status.status, 200);
  assert.match(status.headers["content-type"], /application\/json/);
  assert.equal(JSON.parse(status.body).value.ready, true);

  const session = await request(port, {
    method: "POST",
    path: "/p/p1/wda/session",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ capabilities: { alwaysMatch: {} } }),
  });
  assert.equal(session.status, 200);
  assert.equal(session.headers["x-upstream"], "yes");
  assert.equal(JSON.parse(session.body).value.sessionId, "abc");
  assert.deepEqual(JSON.parse(upstreamSessionBody), { capabilities: { alwaysMatch: {} } });
  assert.ok(upstreamRequests.some((entry) => entry.url === "/status" && entry.method === "GET"));
});

test("WDA proxy returns 404 for an unknown phone and 502 when WDA is down", async () => {
  const unknown = await request(port, { path: "/p/nope/wda/status" });
  assert.equal(unknown.status, 404);

  state.phones.push({ id: "p2", wda: { wdaPort: 1, mjpegPort: 1 } });
  const down = await request(port, { path: "/p/p2/wda/status" });
  assert.equal(down.status, 502);
  assert.equal(JSON.parse(down.body).ok, false);
});

test("MJPEG stream proxies headers and chunks", async () => {
  const res = await request(port, { path: "/p/p1/stream?t=123" });

  assert.equal(res.status, 200);
  assert.equal(res.headers["content-type"], "multipart/x-mixed-replace; boundary=--BoundaryString");
  assert.equal(res.headers["cache-control"], "no-cache");
  assert.equal(res.headers.connection, "close");
  assert.match(res.body, /--BoundaryString/);
  assert.match(res.body, /jpeg-bytes-here/);
});

test("action routes call the injected actions and return their result", async () => {
  const restart = await request(port, { method: "POST", path: "/api/phones/p1/restart-wda" });
  assert.equal(restart.status, 200);
  assert.deepEqual(JSON.parse(restart.body), { ok: true });
  assert.deepEqual(actionCalls.at(-1), ["restartWda", "p1"]);

  const paused = await request(port, { method: "POST", path: "/api/phones/p1/pause" });
  assert.equal(paused.status, 200);
  assert.deepEqual(JSON.parse(paused.body), { ok: false, error: "nope" });

  const unknown = await request(port, { method: "POST", path: "/api/phones/p1/fly-away" });
  assert.equal(unknown.status, 404);
});

test("adopt parses the JSON body and calls the action", async () => {
  const body = {
    udid: "00008101-000000000000001E",
    id: "iphone-13-mini",
    label: "iPhone 13 Mini",
    signing: "trollstore",
    bundleId: "com.lfphone.wda.xctrunner",
  };
  const res = await request(port, {
    method: "POST",
    path: "/api/adopt",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  assert.equal(res.status, 200);
  assert.deepEqual(adopted, body);
  assert.deepEqual(JSON.parse(res.body), {
    ok: true,
    phone: { id: "iphone-13-mini", udid: body.udid },
  });

  const bad = await request(port, {
    method: "POST",
    path: "/api/adopt",
    headers: { "content-type": "application/json" },
    body: "{",
  });
  assert.equal(bad.status, 400);
});
