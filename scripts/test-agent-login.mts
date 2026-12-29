// Tests for agent text sign-in: pure policy, signed cookie and Twilio Verify
// (stubbed fetch). Run: npx tsx --test scripts/test-agent-login.mts
import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_CHECKS_PER_CODE,
  MAX_SENDS_PER_IP_HOUR,
  MAX_SENDS_PER_PHONE_DAY,
  MAX_SENDS_PER_PHONE_WINDOW,
  codeUsable,
  phoneForLogin,
  sendBlockReason,
  type LoginSendRow,
} from "../src/lib/agentLoginPolicy";

process.env.SESSION_SECRET = "test-secret";
delete process.env.AGENT_SESSION_SECRET;
const {
  AGENT_SESSION_MAX_AGE,
  agentSessionsEnabled,
  agentSessionCookie,
  clearedAgentSessionCookie,
  readAgentSession,
  signAgentSession,
} = await import("../src/lib/agentSession");
const { checkVerificationCode, sendVerificationCode, twilioVerifyConfigured } = await import(
  "../src/lib/twilioVerify"
);

const MINUTE = 60_000;
const NOW = new Date("2026-12-29T12:00:00.000Z");

test("phoneForLogin accepts 10-digit and 11-digit forms as E.164", () => {
  assert.equal(phoneForLogin("541-555-1234"), "+15415551234");
  assert.equal(phoneForLogin("1 (541) 555-1234"), "+15415551234");
  assert.equal(phoneForLogin("5415551234"), "+15415551234");
});

test("phoneForLogin rejects short and letter input", () => {
  assert.equal(phoneForLogin("555-1234"), null);
  assert.equal(phoneForLogin("not a phone"), null);
  assert.equal(phoneForLogin("541-555-ABCD"), null);
  assert.equal(phoneForLogin(""), null);
});

function row(phone: string, ip: string | null, minutesAgo: number): LoginSendRow {
  return { phone, ip, createdAt: new Date(NOW.getTime() - minutesAgo * MINUTE) };
}

test("sendBlockReason blocks a phone after 3 sends in 15 minutes", () => {
  const phone = "+15415551234";
  const recent = [row(phone, "203.0.113.1", 1), row(phone, "203.0.113.1", 5), row(phone, "203.0.113.1", 14)];
  assert.equal(sendBlockReason(recent, phone, "203.0.113.1", NOW), "phone");
  assert.equal(sendBlockReason(recent.slice(0, 2), phone, "203.0.113.1", NOW), null);
  assert.equal(MAX_SENDS_PER_PHONE_WINDOW, 3);
});

test("sendBlockReason allows 3 sends spread over 2 hours", () => {
  const phone = "+15415551234";
  const recent = [row(phone, "203.0.113.1", 1), row(phone, "203.0.113.1", 60), row(phone, "203.0.113.1", 110)];
  assert.equal(sendBlockReason(recent, phone, "203.0.113.1", NOW), null);
});

test("sendBlockReason blocks a phone after 8 sends in a day", () => {
  const phone = "+15415551234";
  const recent = [1, 180, 360, 540, 720, 900, 1080, 1260].map((m) => row(phone, "203.0.113.1", m));
  assert.equal(sendBlockReason(recent, phone, "203.0.113.1", NOW), "phone");
  assert.equal(sendBlockReason(recent.slice(0, 7), phone, "203.0.113.1", NOW), null);
  assert.equal(MAX_SENDS_PER_PHONE_DAY, 8);
});

test("sendBlockReason blocks an IP after 10 sends in an hour, 9 doesn't", () => {
  const ip = "203.0.113.7";
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => row(`+1555000${String(i).padStart(4, "0")}`, ip, 1 + i * 5));
  assert.equal(sendBlockReason(rows(10), "+15415551234", ip, NOW), "ip");
  assert.equal(sendBlockReason(rows(9), "+15415551234", ip, NOW), null);
  assert.equal(sendBlockReason(rows(9), "+15415551234", null, NOW), null);
  assert.equal(MAX_SENDS_PER_IP_HOUR, 10);
});

test("codeUsable rejects expired, consumed and exhausted rows", () => {
  const base = { expiresAt: new Date(NOW.getTime() + 10 * MINUTE), consumedAt: null, attempts: 0 };
  assert.equal(codeUsable(base, NOW), true);
  assert.equal(codeUsable({ ...base, expiresAt: NOW }, NOW), false);
  assert.equal(codeUsable({ ...base, expiresAt: new Date(NOW.getTime() - 1) }, NOW), false);
  assert.equal(codeUsable({ ...base, consumedAt: NOW }, NOW), false);
  assert.equal(codeUsable({ ...base, attempts: MAX_CHECKS_PER_CODE }, NOW), false);
  assert.equal(codeUsable({ ...base, attempts: MAX_CHECKS_PER_CODE - 1 }, NOW), true);
});

test("agent session sign/read round trip", () => {
  const t = 1_800_000_000_000;
  const token = signAgentSession("agent-123", t);
  assert.ok(token);
  assert.equal(token.split(".").length, 2);
  assert.equal(readAgentSession(token, t), "agent-123");
  assert.equal(readAgentSession(token, t + AGENT_SESSION_MAX_AGE * 1000 - 1), "agent-123");
});

test("agent session rejects tampered payload and signature", () => {
  const t = 1_800_000_000_000;
  const token = signAgentSession("agent-123", t)!;
  const [payload, signature] = token.split(".");

  const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
    a: string;
    e: number;
  };
  const forgedPayload = Buffer.from(JSON.stringify({ ...decoded, a: "agent-999" })).toString("base64url");
  assert.equal(readAgentSession(`${forgedPayload}.${signature}`, t), null);

  const flipped = `${signature.slice(0, -1)}${signature.endsWith("A") ? "B" : "A"}`;
  assert.equal(readAgentSession(`${payload}.${flipped}`, t), null);
});

test("agent session rejects expired and wrong-length signatures", () => {
  const t = 1_800_000_000_000;
  const token = signAgentSession("agent-123", t)!;
  const [payload, signature] = token.split(".");
  assert.equal(readAgentSession(token, t + AGENT_SESSION_MAX_AGE * 1000), null);
  assert.equal(readAgentSession(`${payload}.${signature.slice(0, -1)}`, t), null);
  assert.equal(readAgentSession(`${payload}.${signature}extra`, t), null);
  assert.equal(readAgentSession("garbage", t), null);
  assert.equal(readAgentSession(undefined, t), null);
});

test("agent session disabled without a secret", () => {
  const savedAgent = process.env.AGENT_SESSION_SECRET;
  const savedSession = process.env.SESSION_SECRET;
  const t = 1_800_000_000_000;
  const token = signAgentSession("agent-123", t)!;
  try {
    delete process.env.AGENT_SESSION_SECRET;
    delete process.env.SESSION_SECRET;
    assert.equal(agentSessionsEnabled(), false);
    assert.equal(signAgentSession("agent-123", t), null);
    assert.equal(readAgentSession(token, t), null);
  } finally {
    if (savedAgent === undefined) delete process.env.AGENT_SESSION_SECRET;
    else process.env.AGENT_SESSION_SECRET = savedAgent;
    if (savedSession === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = savedSession;
  }
});

test("agent session cookie options", () => {
  const opts = agentSessionCookie("value");
  assert.equal(opts.httpOnly, true);
  assert.equal(opts.sameSite, "lax");
  assert.equal(opts.path, "/");
  assert.equal(opts.maxAge, AGENT_SESSION_MAX_AGE);
  assert.equal(opts.secure, process.env.NODE_ENV === "production");
  assert.equal(clearedAgentSessionCookie().maxAge, 0);
});

const TWILIO_VARS = [
  "TWILIO_VERIFY_SERVICE_SID",
  "TWILIO_API_KEY_SID",
  "TWILIO_API_KEY_SECRET",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
] as const;

async function withTwilioEnv(
  values: Partial<Record<(typeof TWILIO_VARS)[number], string>>,
  fn: () => Promise<void>,
): Promise<void> {
  const saved = Object.fromEntries(TWILIO_VARS.map((k) => [k, process.env[k]])) as Record<
    (typeof TWILIO_VARS)[number],
    string | undefined
  >;
  try {
    for (const k of TWILIO_VARS) delete process.env[k];
    for (const [k, v] of Object.entries(values)) {
      if (v !== undefined) process.env[k] = v;
    }
    await fn();
  } finally {
    for (const k of TWILIO_VARS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const SERVICE_SID = "VA00000000000000000000000000000000";
const KEY_AUTH = { TWILIO_VERIFY_SERVICE_SID: SERVICE_SID, TWILIO_API_KEY_SID: "SKtest", TWILIO_API_KEY_SECRET: "keysecret" };
const ACCOUNT_AUTH = {
  TWILIO_VERIFY_SERVICE_SID: SERVICE_SID,
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "authtoken",
};

test("twilioVerifyConfigured checks service SID and either auth pair", async () => {
  await withTwilioEnv({}, async () => {
    assert.equal(twilioVerifyConfigured(), false);
  });
  await withTwilioEnv({ TWILIO_VERIFY_SERVICE_SID: SERVICE_SID }, async () => {
    assert.equal(twilioVerifyConfigured(), false);
  });
  await withTwilioEnv(KEY_AUTH, async () => {
    assert.equal(twilioVerifyConfigured(), true);
  });
  await withTwilioEnv(ACCOUNT_AUTH, async () => {
    assert.equal(twilioVerifyConfigured(), true);
  });
});

test("sendVerificationCode posts To and Channel=sms with Basic auth", async () => {
  await withTwilioEnv(KEY_AUTH, async () => {
    let calledUrl = "";
    let calledInit: RequestInit | undefined;
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      calledUrl = url;
      calledInit = init;
      return new Response(JSON.stringify({ sid: "VE123", status: "pending" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    };
    const ok = await sendVerificationCode("+15415551234", fetchImpl);
    assert.equal(ok, true);
    assert.equal(calledUrl, `https://verify.twilio.com/v2/Services/${SERVICE_SID}/Verifications`);
    assert.equal(calledInit?.method, "POST");
    assert.ok(calledInit?.signal);
    const headers = calledInit?.headers as Record<string, string>;
    assert.ok(headers.Authorization.startsWith("Basic "));
    assert.equal(
      headers.Authorization,
      `Basic ${Buffer.from("SKtest:keysecret").toString("base64")}`,
    );
    assert.match(headers["Content-Type"], /application\/x-www-form-urlencoded/);
    assert.ok(calledInit?.body instanceof URLSearchParams);
    assert.equal((calledInit!.body as URLSearchParams).get("To"), "+15415551234");
    assert.equal((calledInit!.body as URLSearchParams).get("Channel"), "sms");
  });
});

test("sendVerificationCode falls back to account SID auth and returns false on 2xx-less response", async () => {
  await withTwilioEnv(ACCOUNT_AUTH, async () => {
    let auth = "";
    const logs: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    try {
      const ok = await sendVerificationCode("+15415551234", async (_url, init) => {
        auth = (init?.headers as Record<string, string>).Authorization;
        return new Response(JSON.stringify({ code: 21211, message: "bad" }), { status: 400 });
      });
      assert.equal(ok, false);
    } finally {
      console.error = origError;
    }
    assert.equal(auth, `Basic ${Buffer.from("ACtest:authtoken").toString("base64")}`);
    assert.ok(logs.some((line) => line.includes("400") && line.includes("21211")));
    assert.ok(logs.every((line) => !line.includes("authtoken") && !line.includes("Basic ")));
  });
});

test("checkVerificationCode approves only status=approved", async () => {
  await withTwilioEnv(KEY_AUTH, async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const stub = (status: number, body: unknown) => async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    };

    assert.equal(await checkVerificationCode("+15415551234", "123456", stub(200, { status: "approved" })), true);
    assert.equal(await checkVerificationCode("+15415551234", "123456", stub(200, { status: "pending" })), false);

    const logs: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    let notFound: boolean;
    try {
      notFound = await checkVerificationCode(
        "+15415551234",
        "123456",
        stub(404, { code: 20404, message: "The requested resource was not found" }),
      );
    } finally {
      console.error = origError;
    }
    assert.equal(notFound!, false);
    assert.equal(logs.length, 0);

    const first = calls[0];
    assert.equal(first.url, `https://verify.twilio.com/v2/Services/${SERVICE_SID}/VerificationCheck`);
    assert.equal(first.init?.method, "POST");
    const headers = first.init?.headers as Record<string, string>;
    assert.ok(headers.Authorization.startsWith("Basic "));
    assert.ok(first.init?.body instanceof URLSearchParams);
    assert.equal((first.init!.body as URLSearchParams).get("To"), "+15415551234");
    assert.equal((first.init!.body as URLSearchParams).get("Code"), "123456");
  });
});
