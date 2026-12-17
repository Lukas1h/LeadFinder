import assert from "node:assert/strict";
import test from "node:test";

import {
  captureThreadScreenshot,
  createScreenshotController,
  smsUrlForHandle,
} from "../lib/screenshot.mjs";

const silent = { info() {}, warn() {}, error() {} };

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

/** A fake `ctx.fetch` for one WDA. The handler returns [status, body] or null. */
function makeWda(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    let body;
    if (typeof init.body === "string" && init.body) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const { pathname, port } = new URL(url);
    const call = { method, path: pathname, port, body };
    calls.push(call);
    const reply = handler(call);
    if (!reply) throw new Error(`unexpected WDA call: ${method} ${pathname}`);
    return response(reply[0], reply[1]);
  };
  return { fetch, calls };
}

/** The happy-path WDA: unlock, bare session, sms url, keyboard drag, screenshot, cleanup. */
function happyWda() {
  return makeWda((call) => {
    if (call.method === "POST" && call.path === "/wda/unlock") return [200, { value: null }];
    if (call.method === "POST" && call.path === "/session") {
      // No bundleId: Messages refuses a bundleId launch (see screenshot.mjs).
      assert.deepEqual(call.body?.capabilities?.alwaysMatch, {});
      return [200, { sessionId: "s1", value: { sessionId: "s1" } }];
    }
    if (call.method === "POST" && call.path === "/session/s1/url") return [200, { value: null }];
    if (call.method === "GET" && call.path === "/session/s1/window/size") {
      return [200, { value: { width: 390, height: 844 } }];
    }
    if (call.method === "POST" && call.path === "/session/s1/wda/dragfromtoforduration") {
      return [200, { value: null }];
    }
    if (call.method === "GET" && call.path === "/session/s1/screenshot") return [200, { value: "PNGDATA" }];
    if (call.method === "POST" && call.path === "/wda/homescreen") return [200, { value: null }];
    if (call.method === "DELETE" && call.path === "/session/s1") return [200, { value: null }];
    return null;
  });
}

function makeCtx({ fetchImpl, sleep, phone = {}, resign } = {}) {
  const configPhone = { id: "p1", label: "Phone 1", udid: "U1", wdaPort: 8101, ...phone };
  const statePhone = {
    id: "p1",
    label: "Phone 1",
    wda: { state: "ready", wdaPort: configPhone.wdaPort },
    ...phone,
  };
  return {
    config: { phones: [configPhone] },
    state: { phones: [statePhone] },
    log: silent,
    fetch: fetchImpl,
    sleep: sleep ?? (async () => {}),
    now: () => new Date("2026-12-17T20:00:00.000Z"),
    ...(resign !== undefined ? { resign } : {}),
  };
}

async function flush() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

test("smsUrlForHandle builds the Messages deep link", () => {
  assert.equal(smsUrlForHandle("+15415551234"), "sms:+15415551234");
  assert.equal(smsUrlForHandle("  agent@example.com "), "sms:agent@example.com");
});

test("capture opens Messages on the thread and returns the PNG, then cleans up", async () => {
  const { fetch, calls } = happyWda();
  const ctx = makeCtx({ fetchImpl: fetch });
  const png = await captureThreadScreenshot(ctx, "p1", "+15415551234");
  assert.equal(png, "PNGDATA");

  const urlCall = calls.find((c) => c.path === "/session/s1/url");
  assert.equal(urlCall.body.url, "sms:+15415551234");
  const dragCall = calls.find((c) => c.path === "/session/s1/wda/dragfromtoforduration");
  assert.deepEqual(dragCall.body, { fromX: 195, fromY: 523, toX: 195, toY: 717, duration: 0.35 });
  assert.ok(calls.some((c) => c.method === "POST" && c.path === "/wda/unlock"));
  assert.ok(calls.some((c) => c.method === "POST" && c.path === "/wda/homescreen"));
  assert.ok(calls.some((c) => c.method === "DELETE" && c.path === "/session/s1"));
});

test("capture tolerates a failed unlock (already awake)", async () => {
  const base = happyWda();
  const { fetch } = makeWda((call) => {
    if (call.path === "/wda/unlock") return [500, { value: { error: "already unlocked", message: "nope" } }];
    // Re-run the happy handler by falling through its own makeWda is awkward;
    // duplicate the minimal replies here.
    if (call.method === "POST" && call.path === "/session") return [200, { sessionId: "s1", value: { sessionId: "s1" } }];
    if (call.method === "POST" && call.path === "/session/s1/url") return [200, { value: null }];
    if (call.method === "GET" && call.path === "/session/s1/screenshot") return [200, { value: "PNGDATA" }];
    if (call.method === "POST" && call.path === "/wda/homescreen") return [200, { value: null }];
    if (call.method === "DELETE" && call.path === "/session/s1") return [200, { value: null }];
    return base.calls ? null : null;
  });
  const ctx = makeCtx({ fetchImpl: fetch });
  assert.equal(await captureThreadScreenshot(ctx, "p1", "+15415551234"), "PNGDATA");
});

test("capture refuses a phone whose WDA is not ready, without touching WDA", async () => {
  const { fetch, calls } = happyWda();
  const ctx = makeCtx({ fetchImpl: fetch, phone: { wda: { state: "down", wdaPort: 8101 } } });
  await assert.rejects(() => captureThreadScreenshot(ctx, "p1", "+15415551234"), /not ready/);
  assert.equal(calls.length, 0);
});

test("capture refuses an unknown phone", async () => {
  const { fetch } = happyWda();
  const ctx = makeCtx({ fetchImpl: fetch });
  await assert.rejects(() => captureThreadScreenshot(ctx, "nope", "+15415551234"), /unknown phone/);
});

test("controller posts the capture result and dedupes repeat enqueues", async () => {
  const { fetch } = happyWda();
  const posted = [];
  const ctx = makeCtx({ fetchImpl: fetch });
  const controller = createScreenshotController(ctx, {
    postResult: async (body) => {
      posted.push(body);
    },
  });

  const item = { id: "r1", phoneId: "p1", handle: "+15415551234" };
  controller.enqueue([item]);
  controller.enqueue([item]); // same poll re-sent / duplicate: captured once
  await flush();

  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0], { id: "r1", phoneId: "p1", ok: true, imageBase64: "PNGDATA" });
  assert.equal(ctx.state.phones[0].screenshot.state, "done");
});

test("controller posts a failure when WDA errors, and still cleans up", async () => {
  const { fetch, calls } = makeWda((call) => {
    if (call.method === "POST" && call.path === "/wda/unlock") return [200, { value: null }];
    if (call.method === "POST" && call.path === "/session") return [200, { sessionId: "s1", value: { sessionId: "s1" } }];
    if (call.method === "POST" && call.path === "/session/s1/url") return [200, { value: null }];
    if (call.method === "GET" && call.path === "/session/s1/window/size") {
      return [200, { value: { width: 390, height: 844 } }];
    }
    if (call.method === "POST" && call.path === "/session/s1/wda/dragfromtoforduration") {
      return [200, { value: null }];
    }
    if (call.method === "GET" && call.path === "/session/s1/screenshot") {
      return [500, { value: { error: "unknown error", message: "screen is locked" } }];
    }
    if (call.method === "POST" && call.path === "/wda/homescreen") return [200, { value: null }];
    if (call.method === "DELETE" && call.path === "/session/s1") return [200, { value: null }];
    return null;
  });
  const posted = [];
  const ctx = makeCtx({ fetchImpl: fetch });
  const controller = createScreenshotController(ctx, {
    postResult: async (body) => {
      posted.push(body);
    },
  });

  controller.enqueue([{ id: "r2", phoneId: "ghost", handle: "+15415551234" }]);
  controller.enqueue([{ id: "r3", phoneId: "p1", handle: "+15415551234" }]);
  await flush();

  assert.equal(posted.length, 2);
  assert.equal(posted[0].ok, false);
  assert.match(posted[0].error, /unknown phone/);
  assert.equal(posted[1].ok, false);
  assert.match(posted[1].error, /screen is locked/);
  // Cleanup ran even though the screenshot failed.
  assert.ok(calls.some((c) => c.method === "DELETE" && c.path === "/session/s1"));
  assert.equal(ctx.state.phones[0].screenshot.state, "failed");
});

test("controller waits out a pairing on the same phone before capturing", async () => {
  const { fetch, calls } = happyWda();
  const posted = [];
  const ctx = makeCtx({ fetchImpl: fetch });
  const phone = ctx.state.phones[0];
  phone.pairing = { state: "pairing" };
  let sleeps = 0;
  ctx.sleep = async () => {
    sleeps++;
    if (sleeps >= 2) phone.pairing = { state: "ok" };
  };
  const controller = createScreenshotController(ctx, {
    postResult: async (body) => {
      posted.push(body);
    },
  });

  controller.enqueue([{ id: "r4", phoneId: "p1", handle: "+15415551234" }]);
  await flush();

  assert.equal(posted.length, 1);
  assert.equal(posted[0].ok, true);
  // No WDA session was opened while pairing owned the phone.
  const firstSession = calls.findIndex((c) => c.path === "/session");
  assert.ok(firstSession >= 0);
  assert.ok(sleeps >= 2);
});
