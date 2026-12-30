import assert from "node:assert/strict";
import { test } from "node:test";

import { deliveryStatus, formatRemaining, photoDeadline } from "../src/lib/photoDelivery";

function at(iso: string): Date {
  return new Date(iso);
}

test("photoDeadline: 2 PM PDT shoot -> next day 17:00Z", () => {
  // 2026-07-15 14:00 PDT = 21:00Z
  assert.equal(photoDeadline(at("2026-07-15T21:00:00Z")).toISOString(), "2026-07-16T17:00:00.000Z");
});

test("photoDeadline: 2 PM PST shoot -> next day 18:00Z", () => {
  // 2026-01-15 14:00 PST = 22:00Z
  assert.equal(photoDeadline(at("2026-01-15T22:00:00Z")).toISOString(), "2026-01-16T18:00:00.000Z");
});

test("photoDeadline: 11:30 PM Pacific shoot uses the Pacific date, not the UTC date", () => {
  // 2026-07-15 23:30 PDT = 2026-07-16T06:30Z; due 2026-07-16 10:00 PDT = 17:00Z
  assert.equal(photoDeadline(at("2026-07-16T06:30:00Z")).toISOString(), "2026-07-16T17:00:00.000Z");
  // Winter: 2026-01-15 23:30 PST = 2026-01-16T07:30Z; due 2026-01-16 10:00 PST = 18:00Z
  assert.equal(photoDeadline(at("2026-01-16T07:30:00Z")).toISOString(), "2026-01-16T18:00:00.000Z");
});

test("photoDeadline: DST transitions (spring forward and fall back)", () => {
  // Shoot Mar 7 2026 (PST) -> Mar 8 2026 10:00 PDT = 17:00Z.
  assert.equal(photoDeadline(at("2026-03-07T22:00:00Z")).toISOString(), "2026-03-08T17:00:00.000Z");
  // Shoot Mar 8 2026 (PDT) -> Mar 9 2026 10:00 PDT = 17:00Z.
  assert.equal(photoDeadline(at("2026-03-08T21:00:00Z")).toISOString(), "2026-03-09T17:00:00.000Z");
  // Shoot Oct 31 2026 (PDT) -> Nov 1 2026 10:00 PST = 18:00Z.
  assert.equal(photoDeadline(at("2026-10-31T21:00:00Z")).toISOString(), "2026-11-01T18:00:00.000Z");
  // Shoot Nov 1 2026 (PST) -> Nov 2 2026 10:00 PST = 18:00Z.
  assert.equal(photoDeadline(at("2026-11-01T22:00:00Z")).toISOString(), "2026-11-02T18:00:00.000Z");
});

test("deliveryStatus: unscheduled when there is no shoot time", () => {
  const status = deliveryStatus({
    now: at("2026-07-15T21:00:00Z"),
    shootAt: null,
    dateTentative: false,
    shot: false,
    delivered: false,
  });
  assert.deepEqual(status, {
    state: "unscheduled",
    shootAt: null,
    deadline: null,
    progress: 0,
    msRemaining: 0,
  });
});

test("deliveryStatus: requested when tentative and not shot yet", () => {
  const status = deliveryStatus({
    now: at("2026-07-15T20:00:00Z"),
    shootAt: at("2026-07-15T21:00:00Z"),
    dateTentative: true,
    shot: false,
    delivered: false,
  });
  assert.equal(status.state, "requested");
  assert.equal(status.progress, 0);
  assert.equal(status.msRemaining, 60 * 60 * 1000);
  assert.equal(status.deadline?.toISOString(), "2026-07-16T17:00:00.000Z");
});

test("deliveryStatus: requested remaining time clamps at zero", () => {
  const status = deliveryStatus({
    now: at("2026-07-15T23:00:00Z"),
    shootAt: at("2026-07-15T21:00:00Z"),
    dateTentative: true,
    shot: false,
    delivered: false,
  });
  assert.equal(status.state, "requested");
  assert.equal(status.msRemaining, 0);
});

test("deliveryStatus: upcoming before the shoot when not tentative", () => {
  const status = deliveryStatus({
    now: at("2026-07-15T19:30:00Z"),
    shootAt: at("2026-07-15T21:00:00Z"),
    dateTentative: false,
    shot: false,
    delivered: false,
  });
  assert.equal(status.state, "upcoming");
  assert.equal(status.progress, 0);
  assert.equal(status.msRemaining, 90 * 60 * 1000);
});

test("deliveryStatus: editing after shoot, progress midway ~0.5", () => {
  // Shoot 14:00 PDT, deadline next day 10:00 PDT = 20 hours later. Midway is +10h.
  const status = deliveryStatus({
    now: at("2026-07-16T07:00:00Z"),
    shootAt: at("2026-07-15T21:00:00Z"),
    dateTentative: false,
    shot: true,
    delivered: false,
  });
  assert.equal(status.state, "editing");
  assert.ok(Math.abs(status.progress - 0.5) < 1e-9);
  assert.equal(status.msRemaining, 10 * 60 * 60 * 1000);
});

test("deliveryStatus: editing once shoot time passed even if not marked shot", () => {
  const status = deliveryStatus({
    now: at("2026-07-16T00:00:00Z"),
    shootAt: at("2026-07-15T21:00:00Z"),
    dateTentative: false,
    shot: false,
    delivered: false,
  });
  assert.equal(status.state, "editing");
  assert.ok(status.progress > 0 && status.progress < 1);
});

test("deliveryStatus: marked shot early stays editing with progress 0", () => {
  const status = deliveryStatus({
    now: at("2026-07-15T20:00:00Z"),
    shootAt: at("2026-07-15T21:00:00Z"),
    dateTentative: false,
    shot: true,
    delivered: false,
  });
  assert.equal(status.state, "editing");
  assert.equal(status.progress, 0);
  assert.equal(status.msRemaining, 21 * 60 * 60 * 1000);
});

test("deliveryStatus: late at and past the deadline", () => {
  for (const iso of ["2026-07-16T17:00:00Z", "2026-07-17T00:00:00Z"]) {
    const status = deliveryStatus({
      now: at(iso),
      shootAt: at("2026-07-15T21:00:00Z"),
      dateTentative: false,
      shot: true,
      delivered: false,
    });
    assert.equal(status.state, "late");
    assert.equal(status.progress, 1);
    assert.equal(status.msRemaining, 0);
  }
});

test("deliveryStatus: delivered wins and still computes deadline", () => {
  const status = deliveryStatus({
    now: at("2026-07-15T22:00:00Z"),
    shootAt: at("2026-07-15T21:00:00Z"),
    dateTentative: false,
    shot: false,
    delivered: true,
  });
  assert.equal(status.state, "delivered");
  assert.equal(status.progress, 1);
  assert.equal(status.msRemaining, 0);
  assert.equal(status.deadline?.toISOString(), "2026-07-16T17:00:00.000Z");
});

test("deliveryStatus: delivered with no shoot time", () => {
  const status = deliveryStatus({
    now: at("2026-07-15T22:00:00Z"),
    shootAt: null,
    dateTentative: false,
    shot: false,
    delivered: true,
  });
  assert.equal(status.state, "delivered");
  assert.equal(status.deadline, null);
});

test("formatRemaining outputs", () => {
  const minute = 60 * 1000;
  const hour = 60 * minute;
  assert.equal(formatRemaining(30 * 1000), "less than a minute");
  assert.equal(formatRemaining(0), "less than a minute");
  assert.equal(formatRemaining(-5000), "less than a minute");
  assert.equal(formatRemaining(45 * minute), "45 min");
  assert.equal(formatRemaining(2 * hour + 15 * minute), "2 h 15 min");
  assert.equal(formatRemaining(2 * hour), "2 h");
  assert.equal(formatRemaining(24 * hour + 3 * hour), "1 day 3 h");
  assert.equal(formatRemaining(2 * 24 * hour + 5 * hour), "2 days 5 h");
  assert.equal(formatRemaining(24 * hour), "1 day");
});
