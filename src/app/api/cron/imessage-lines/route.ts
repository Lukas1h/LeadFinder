import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { imessageLines } from "@/db/schema";
import { dispatchDueRuns } from "@/lib/autoReply/dispatch";
import {
  dispatchDueRuns as dispatchDueAutomationRuns,
  enrollDue as enrollDueAutomations,
  expireStaleApprovals,
} from "@/lib/automations/runtime";
import { isInWindow, localParts } from "@/lib/autoOutreach/pacing";
import { isBluetoothLine, phoneAlertsFor } from "@/lib/autoOutreach/phoneAlerts";
import { recordBridgeEvents } from "@/lib/bridgeEvents";
import { evaluateDeliverability, startDeliverabilityRun } from "@/lib/deliverability/check";
import { notifyLineOffline, notifyLinePhone } from "@/lib/push";

/** A Mac quiet this long is offline (it heartbeats every 60 s). */
const OFFLINE_AFTER_MS = 15 * 60 * 1000;
/** The cron runs every 5 min, so this band fires exactly once per outage. */
const NOTIFY_BAND_MS = 5 * 60 * 1000;

/**
 * Every 5 minutes: push "916 Mac offline" when a line that's switched on,
 * inside its sending hours, hasn't heard from its Mac for 15 minutes (asleep
 * in a backpack, off the hotspot). Nothing sends while it's offline; the
 * bridge picks back up on its own when it reconnects.
 */
export async function GET(request: NextRequest) {
  if (request.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const now = new Date();

  // Auto replies are scheduled independently of a line being on auto_send
  // (a manual line can still answer a reply); this is the browser-free
  // dispatcher's second hook, after the bridge's own poll.
  let autoReplies: Awaited<ReturnType<typeof dispatchDueRuns>> | null = null;
  try {
    autoReplies = await dispatchDueRuns(now);
  } catch (err) {
    console.error("auto-reply dispatch failed", err);
  }

  // Automations follow the same cron: scan sources whose interval elapsed,
  // expire stale approvals, then dispatch due runs. Each step is isolated so
  // one failing can never stop the others or the line alerts below.
  let automationsEnrolled: Awaited<ReturnType<typeof enrollDueAutomations>> | null = null;
  try {
    automationsEnrolled = await enrollDueAutomations(now);
  } catch (err) {
    console.error("automation enroll failed", err);
  }
  let automationApprovalsExpired: Awaited<ReturnType<typeof expireStaleApprovals>> | null = null;
  try {
    automationApprovalsExpired = await expireStaleApprovals(now);
  } catch (err) {
    console.error("automation approval expiry failed", err);
  }
  let automationRuns: Awaited<ReturnType<typeof dispatchDueAutomationRuns>> | null = null;
  try {
    automationRuns = await dispatchDueAutomationRuns(now);
  } catch (err) {
    console.error("automation dispatch failed", err);
  }

  // Deliverability checks (lib/deliverability/check.ts): settle finished test
  // runs, then start the weekday 7:00 and 13:00 checks. The 2-hour dedupe in
  // startDeliverabilityRun prevents a double trigger within the 10-minute band.
  let deliverabilityEvaluation: Awaited<ReturnType<typeof evaluateDeliverability>> | null = null;
  try {
    deliverabilityEvaluation = await evaluateDeliverability(now);
  } catch (err) {
    console.error("deliverability evaluation failed", err);
  }
  let deliverabilityRun: Awaited<ReturnType<typeof startDeliverabilityRun>> | null = null;
  try {
    const pacific = localParts(now, "America/Los_Angeles");
    if (pacific.weekday >= 1 && pacific.weekday <= 5) {
      if (pacific.minuteOfDay >= 7 * 60 && pacific.minuteOfDay < 7 * 60 + 10) {
        deliverabilityRun = await startDeliverabilityRun("morning");
      } else if (pacific.minuteOfDay >= 13 * 60 && pacific.minuteOfDay < 13 * 60 + 10) {
        deliverabilityRun = await startDeliverabilityRun("midday");
      }
    }
  } catch (err) {
    console.error("deliverability run start failed", err);
  }

  // Daily cold plans (lib/autoOutreach/plan.ts): rebuild any line's plan older
  // than 55 min here, so the bridge's send poll rarely has to build one.
  const coldPlans: string[] = [];
  try {
    const { getColdQueue } = await import("@/lib/autoOutreach/pick");
    for (const line of await db.select().from(imessageLines)) {
      if (!line.marketKey) continue;
      if (line.queueSnapshotAt && now.getTime() - line.queueSnapshotAt.getTime() < 55 * 60 * 1000) continue;
      await getColdQueue(line, { forceRefresh: true, now });
      coldPlans.push(line.label ?? line.id);
    }
  } catch (err) {
    console.error("cold plan rebuild failed", err);
  }

  // Bluetooth (MAP) lines: phone/bridge alerts for every line, paused or not
  // (lib/autoOutreach/phoneAlerts.ts). They replace the Mac-offline push below.
  const allLines = await db.select().from(imessageLines);
  const phoneAlerts: string[] = [];
  for (const line of allLines) {
    for (const alert of phoneAlertsFor(line, now)) {
      try {
        await notifyLinePhone(alert.title, alert.body);
        phoneAlerts.push(`${line.phone}: ${alert.title}`);
      } catch (err) {
        console.error("line phone alert failed", line.phone, err);
      }
      try {
        await recordBridgeEvents([
          {
            kind: "line_alert",
            severity: "warn",
            at: now,
            lineId: line.id,
            title: alert.title,
            detail: alert.body,
            dedupeKey: `line_alert:${line.id}:${alert.title}:${Math.floor(now.getTime() / 300000)}`,
          },
        ]);
      } catch (err) {
        console.error("line alert event failed", line.id, alert.title, err);
      }
    }
  }

  const lines = allLines.filter((line) => line.autoSend);
  const notified: string[] = [];
  for (const line of lines) {
    if (isBluetoothLine(line.lastSeenInfo)) continue;
    if (line.pausedReason || !line.lastSeenAt || !isInWindow(line, now)) continue;
    const quietMs = now.getTime() - line.lastSeenAt.getTime();
    if (quietMs < OFFLINE_AFTER_MS || quietMs >= OFFLINE_AFTER_MS + NOTIFY_BAND_MS) continue;
    await notifyLineOffline(line.phone, line.lastSeenAt, line.timeZone);
    notified.push(line.phone);
  }
  return NextResponse.json({
    checked: lines.length,
    notified,
    phoneAlerts,
    autoReplies,
    automationsEnrolled,
    automationApprovalsExpired,
    automationRuns,
    deliverabilityEvaluation,
    deliverabilityRun,
    coldPlans,
  });
}
