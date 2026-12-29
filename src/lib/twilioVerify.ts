/**
 * Twilio Verify for the agent dashboard's texted sign-in code
 * (src/lib/agentLogin.ts). Uses the Verify service in
 * TWILIO_VERIFY_SERVICE_SID, authenticated with the API key pair when present,
 * else the account SID + auth token.
 */

export type VerifyFetch = (input: string, init?: RequestInit) => Promise<Response>;

const defaultFetch: VerifyFetch = (input, init) => fetch(input, init);

function serviceSid(): string | null {
  return process.env.TWILIO_VERIFY_SERVICE_SID?.trim() || null;
}

function authorization(): string | null {
  const keySid = process.env.TWILIO_API_KEY_SID;
  const keySecret = process.env.TWILIO_API_KEY_SECRET;
  if (keySid && keySecret) {
    return `Basic ${Buffer.from(`${keySid}:${keySecret}`).toString("base64")}`;
  }
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  if (accountSid && authToken) {
    return `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`;
  }
  return null;
}

export function twilioVerifyConfigured(): boolean {
  return Boolean(serviceSid() && authorization());
}

async function postForm(
  path: string,
  params: Record<string, string>,
  fetchImpl: VerifyFetch,
): Promise<{ res: Response } | { res: null; reason: string }> {
  const sid = serviceSid();
  const auth = authorization();
  if (!sid || !auth) return { res: null, reason: "Twilio Verify isn't configured" };
  try {
    const res = await fetchImpl(`https://verify.twilio.com/v2/Services/${encodeURIComponent(sid)}/${path}`, {
      method: "POST",
      headers: {
        Authorization: auth,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(10_000),
    });
    return { res };
  } catch (err) {
    return { res: null, reason: err instanceof Error ? err.message : String(err) };
  }
}

async function logFailure(action: "send" | "check", res: Response): Promise<void> {
  let code: string | number | null = null;
  try {
    const text = await res.text();
    try {
      const body = JSON.parse(text) as { code?: unknown };
      if (typeof body.code === "string" || typeof body.code === "number") code = body.code;
    } catch {
      // Non-JSON error body — status alone is still useful.
    }
  } catch {
    // Couldn't read the body; log the status.
  }
  console.error(
    `Twilio Verify ${action} failed: status ${res.status}${code != null ? `, code ${code}` : ""}`,
  );
}

export async function sendVerificationCode(
  e164: string,
  fetchImpl: VerifyFetch = defaultFetch,
): Promise<boolean> {
  const result = await postForm("Verifications", { To: e164, Channel: "sms" }, fetchImpl);
  if (!result.res) {
    console.error(`Twilio Verify send failed: ${result.reason}`);
    return false;
  }
  if (result.res.ok) return true;
  await logFailure("send", result.res);
  return false;
}

export async function checkVerificationCode(
  e164: string,
  code: string,
  fetchImpl: VerifyFetch = defaultFetch,
): Promise<boolean> {
  const result = await postForm("VerificationCheck", { To: e164, Code: code }, fetchImpl);
  if (!result.res) {
    console.error(`Twilio Verify check failed: ${result.reason}`);
    return false;
  }
  if (result.res.status === 404) return false;
  if (!result.res.ok) {
    await logFailure("check", result.res);
    return false;
  }
  try {
    const body = (await result.res.json()) as { status?: unknown };
    return body.status === "approved";
  } catch {
    return false;
  }
}
