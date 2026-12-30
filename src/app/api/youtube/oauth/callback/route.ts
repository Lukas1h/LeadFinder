import { NextRequest, NextResponse } from "next/server";

const STATE_COOKIE = "yt_oauth_state";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function requestOrigin(req: NextRequest): string {
  const configured = process.env.YOUTUBE_OAUTH_ORIGIN?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  const forwardedHost = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const host = forwardedHost || req.headers.get("host") || req.nextUrl.host;
  const forwardedProto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const proto = forwardedProto || req.nextUrl.protocol.replace(/:$/, "");
  return `${proto}://${host}`;
}

function page(body: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>YouTube sign-in</title></head>
<body style="font-family:system-ui,-apple-system,sans-serif;max-width:680px;margin:48px auto;padding:0 20px;line-height:1.5;color:#111">
${body}
</body>
</html>`;
}

function sendPage(body: string, status: number, secure: boolean): NextResponse {
  const res = new NextResponse(page(body), {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
  res.cookies.set(STATE_COOKIE, "", {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
  return res;
}

function errorBody(title: string, detail: string): string {
  return `<h1 style="font-size:20px">${escapeHtml(title)}</h1>
<p>${escapeHtml(detail)}</p>
<p><a href="/api/youtube/oauth/start">Try again</a></p>`;
}

/**
 * Google OAuth callback: verifies the state cookie, exchanges the code for a
 * refresh token, looks up the channel name, and shows the token once so it
 * can be pasted into Vercel. The token is never logged or stored here.
 */
export async function GET(req: NextRequest) {
  const origin = requestOrigin(req);
  const redirectUri = `${origin}/api/youtube/oauth/callback`;
  const secure = redirectUri.startsWith("https://");
  const url = new URL(req.url);
  const expectedState = req.cookies.get(STATE_COOKIE)?.value;
  const state = url.searchParams.get("state");
  const error = url.searchParams.get("error");
  const code = url.searchParams.get("code");

  if (!expectedState || !state || expectedState !== state) {
    return sendPage(errorBody("YouTube sign-in expired", "The sign-in session was invalid or expired. Start again from Settings → YouTube."), 400, secure);
  }
  if (error) {
    return sendPage(errorBody("YouTube sign-in was cancelled", `Google returned: ${error}. Start again from Settings → YouTube.`), 400, secure);
  }
  if (!code) {
    return sendPage(errorBody("YouTube sign-in failed", "Google didn't send an authorization code. Start again from Settings → YouTube."), 400, secure);
  }

  const clientId = process.env.YOUTUBE_CLIENT_ID?.trim();
  const clientSecret = process.env.YOUTUBE_CLIENT_SECRET?.trim();
  const missing: string[] = [];
  if (!clientId) missing.push("YOUTUBE_CLIENT_ID");
  if (!clientSecret) missing.push("YOUTUBE_CLIENT_SECRET");
  if (!clientId || !clientSecret) {
    return sendPage(errorBody("YouTube sign-in isn't configured", `Missing environment variable${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}.`), 400, secure);
  }

  let tokenJson: { access_token?: unknown; refresh_token?: unknown; error?: unknown; error_description?: unknown } = {};
  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
      cache: "no-store",
    });
    try {
      tokenJson = (await tokenRes.json()) as typeof tokenJson;
    } catch {
      tokenJson = {};
    }
    if (!tokenRes.ok) {
      const reason =
        typeof tokenJson.error_description === "string"
          ? tokenJson.error_description
          : typeof tokenJson.error === "string"
            ? tokenJson.error
            : `HTTP ${tokenRes.status}`;
      return sendPage(errorBody("YouTube sign-in failed", `Google rejected the token exchange: ${reason}`), 400, secure);
    }
  } catch {
    return sendPage(errorBody("YouTube sign-in failed", "Couldn't reach Google to finish the sign-in. Try again."), 400, secure);
  }

  const accessToken = typeof tokenJson.access_token === "string" && tokenJson.access_token ? tokenJson.access_token : null;
  if (!accessToken) {
    return sendPage(errorBody("YouTube sign-in failed", "Google didn't return an access token. Try again."), 400, secure);
  }

  let channelName: string | null = null;
  try {
    const channelRes = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: "no-store",
    });
    if (channelRes.ok) {
      const data = (await channelRes.json()) as { items?: Array<{ snippet?: { title?: unknown } }> };
      const title = data.items?.[0]?.snippet?.title;
      if (typeof title === "string" && title.trim()) channelName = title.trim();
    }
  } catch {
    // The channel name is only a confirmation; the token is what matters.
  }
  const channelLine = channelName
    ? `<p>Channel: <strong>${escapeHtml(channelName)}</strong></p>`
    : `<p><strong>No YouTube channel came back for this sign-in.</strong> If the Hahn Media channel is a brand account, start again and pick the channel itself (not the personal account) on Google's account chooser. Uploads go to whichever channel this token belongs to.</p>`;

  const refreshToken =
    typeof tokenJson.refresh_token === "string" && tokenJson.refresh_token ? tokenJson.refresh_token : null;

  if (!refreshToken) {
    return sendPage(
      `<h1 style="font-size:20px">Google didn't send a refresh token</h1>
${channelLine}
<p>Google only sends a refresh token the first time the app is granted access. Remove this app's access at
<a href="https://myaccount.google.com/permissions">https://myaccount.google.com/permissions</a>, then
<a href="/api/youtube/oauth/start">try signing in again</a>.</p>`,
      200,
      secure,
    );
  }

  const safeToken = escapeHtml(refreshToken);
  return sendPage(
    `<h1 style="font-size:20px">YouTube is connected</h1>
${channelLine}
<p>Copy this refresh token:</p>
<textarea id="token" readonly rows="3" style="width:100%;box-sizing:border-box;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;padding:8px;border:1px solid #ccc;border-radius:6px">${safeToken}</textarea>
<p><button id="copy" type="button" onclick="copyToken()" style="padding:8px 14px;border:1px solid #111;border-radius:6px;background:#111;color:#fff;cursor:pointer">Copy</button></p>
<p>Next, add it as a production environment variable:</p>
<pre style="background:#f4f4f4;padding:10px;border-radius:6px;overflow:auto"><code>vercel env add YOUTUBE_REFRESH_TOKEN production</code></pre>
<p>Paste the token when prompted, then redeploy.</p>
<p><strong>This page is the only time it's shown. It is not stored or logged.</strong></p>
<script>
function copyToken() {
  var textarea = document.getElementById("token");
  var button = document.getElementById("copy");
  textarea.select();
  navigator.clipboard.writeText(textarea.value).then(function () {
    button.textContent = "Copied";
    setTimeout(function () { button.textContent = "Copy"; }, 2000);
  }, function () {
    document.execCommand("copy");
  });
}
</script>`,
    200,
    secure,
  );
}
