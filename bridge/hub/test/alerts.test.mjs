import assert from "node:assert/strict";
import test from "node:test";

import { createAlerts, PUSH_LIMIT_MS } from "../lib/alerts.mjs";

const silent = { info() {}, warn() {}, error() {} };

function makeCtx(start = Date.parse("2026-01-01T00:00:00.000Z")) {
  const state = { alerts: [] };
  let nowMs = start;
  const ctx = {
    state,
    log: silent,
    now: () => new Date(nowMs),
  };
  const api = createAlerts(ctx);
  return {
    state,
    api,
    advance(ms) {
      nowMs += ms;
    },
    nowMs: () => nowMs,
  };
}

test("alert raises state and queues one push", () => {
  const { state, api } = makeCtx();

  api.alert("wda-down:p1", { phoneId: "p1", title: "WDA down", body: "not ready" });

  assert.equal(state.alerts.length, 1);
  assert.deepEqual(state.alerts[0], {
    key: "wda-down:p1",
    phoneId: "p1",
    title: "WDA down",
    body: "not ready",
    since: "2026-01-01T00:00:00.000Z",
  });
  assert.deepEqual(api.pendingPushes(), [
    { key: "wda-down:p1", phoneId: "p1", title: "WDA down", body: "not ready" },
  ]);
});

test("a raised alert does not queue a second push, but refreshes its text", () => {
  const { state, api } = makeCtx();

  api.alert("x", { title: "one", body: "first" });
  api.alert("x", { title: "two", body: "second" });

  assert.equal(state.alerts.length, 1);
  assert.equal(state.alerts[0].title, "two");
  assert.equal(state.alerts[0].body, "second");
  assert.equal(api.pendingPushes().length, 1);
});

test("clearAlert removes the alert and any un-pushed notification", () => {
  const { state, api } = makeCtx();

  api.alert("x", { title: "one" });
  assert.equal(api.pendingPushes().length, 1);

  api.clearAlert("x");

  assert.deepEqual(state.alerts, []);
  assert.deepEqual(api.pendingPushes(), []);
});

test("same key never pushes more than once per 6 h, even after clearing", () => {
  const { state, api, advance } = makeCtx();

  api.alert("wda-down:p1", { phoneId: "p1", title: "down" });
  api.markPushed("wda-down:p1");
  assert.deepEqual(api.pendingPushes(), []);

  api.clearAlert("wda-down:p1");
  advance(60 * 60 * 1000);
  api.alert("wda-down:p1", { phoneId: "p1", title: "down again" });

  // Raised again (new occurrence) but inside the 6 h window: no push.
  assert.equal(state.alerts.length, 1);
  assert.deepEqual(api.pendingPushes(), []);

  api.clearAlert("wda-down:p1");
  advance(PUSH_LIMIT_MS - 60 * 60 * 1000 + 1);
  api.alert("wda-down:p1", { phoneId: "p1", title: "down later" });

  assert.equal(api.pendingPushes().length, 1);
});

test("the 6 h limit is per key", () => {
  const { api } = makeCtx();

  api.alert("a", { title: "a" });
  api.markPushed("a");
  api.alert("b", { title: "b" });

  assert.deepEqual(
    api.pendingPushes().map((item) => item.key),
    ["b"],
  );
});

test("markPushed only drops the named push", () => {
  const { api } = makeCtx();

  api.alert("a", { title: "a" });
  api.alert("b", { title: "b" });
  api.markPushed("a");

  assert.deepEqual(
    api.pendingPushes().map((item) => item.key),
    ["b"],
  );
});
