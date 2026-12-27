// LeadFinder linechat server API client with injected fetch.

export const API_TIMEOUT_MS = 30_000;

function clip(s, max = 300) {
  const flat = String(s ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max) : flat;
}

export function createApi({
  url,
  token,
  fetchImpl = globalThis.fetch,
  timeoutMs = API_TIMEOUT_MS,
} = {}) {
  const base = String(url || "").replace(/\/+$/, "");
  if (!base) throw new Error("api url is required");
  if (typeof fetchImpl !== "function") throw new Error("fetch implementation is required");

  async function request(method, urlPath, body) {
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    const opts = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      opts.signal = AbortSignal.timeout(timeoutMs);
    }
    const res = await fetchImpl(base + urlPath, opts);
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      throw new Error(
        `HTTP ${res.status} ${method} ${urlPath}: ${clip(text, 300)}`
      );
    }
    if (!data || typeof data !== "object") {
      throw new Error(`invalid JSON response from ${method} ${urlPath}`);
    }
    if (data.error) {
      throw new Error(`${method} ${urlPath} error: ${clip(data.error, 300)}`);
    }
    return data;
  }

  return {
    getInbox(since) {
      return request("GET", `/api/linechat/v1/inbox?since=${encodeURIComponent(since)}`);
    },
    getThread(lineId, handle) {
      return request(
        "GET",
        `/api/linechat/v1/thread?lineId=${encodeURIComponent(lineId)}&handle=${encodeURIComponent(handle)}`
      );
    },
    async postSend(lineId, to, text) {
      const data = await request("POST", "/api/linechat/v1/send", {
        lineId,
        to,
        texts: [text],
      });
      if (data.ok !== true) {
        throw new Error(`send failed: ${clip(JSON.stringify(data), 300)}`);
      }
      return data;
    },
    postFlag(payload) {
      return request("POST", "/api/linechat/v1/flag", payload);
    },
  };
}
