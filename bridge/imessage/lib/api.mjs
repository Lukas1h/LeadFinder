// Tiny outbound-only HTTP client for the LeadFinder bridge API.
// Network failures never throw: they arm an exponential backoff (max 60 s)
// and the caller simply tries again on its next tick.

import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { sanitizeMessage } from "./log.mjs";

const REQUEST_TIMEOUT_MS = 25_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;

export function describeNetworkError(err) {
  if (err?.name === "TimeoutError" || err?.name === "AbortError") {
    return "request timed out";
  }
  const aggregateCode = Array.isArray(err?.cause?.errors)
    ? err.cause.errors.map((inner) => inner?.code).find(Boolean)
    : null;
  const code = err?.cause?.code || aggregateCode || err?.code;
  if (code) return `network error (${code})`;
  if (err?.cause?.message) return sanitizeMessage(err.cause.message, 200);
  return sanitizeMessage(err?.message || "network error", 200);
}

export class Backoff {
  constructor({ baseMs = 2_000, maxMs = 60_000 } = {}) {
    this.baseMs = baseMs;
    this.maxMs = maxMs;
    this.failures = 0;
    this.nextAt = 0;
  }

  ready() {
    return Date.now() >= this.nextAt;
  }

  fail() {
    this.failures += 1;
    const delay = Math.min(this.maxMs, this.baseMs * 2 ** (this.failures - 1));
    this.nextAt = Date.now() + delay;
    return delay;
  }

  reset() {
    this.failures = 0;
    this.nextAt = 0;
  }
}

export class ApiClient {
  constructor({ baseUrl, token, version, logger }) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.token = token;
    this.version = version;
    this.logger = logger;
    this.backoff = new Backoff();
  }

  /**
   * @returns {Promise<{ok: boolean, skipped?: boolean, status?: number,
   *   data?: any, error?: string, retryable?: boolean}>}
   */
  async post(endpoint, body) {
    if (!this.backoff.ready()) {
      return { ok: false, skipped: true, error: "backoff" };
    }

    const url = `${this.baseUrl}/api/bridge/v1/${endpoint}`;
    let response;

    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
          "User-Agent": `leadfinder-bridge/${this.version}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const reason = describeNetworkError(err);
      const delay = this.backoff.fail();
      this.logger.error(
        `POST ${endpoint}: ${reason}; backing off ${Math.round(delay / 1000)}s`,
      );
      return { ok: false, error: reason, retryable: true };
    }

    if (!response.ok) {
      const retryable = response.status >= 500 || response.status === 429;
      const authError = response.status === 401 || response.status === 403;
      const shouldBackoff = retryable || authError;
      const delay = shouldBackoff ? this.backoff.fail() : 0;
      const hint = authError ? " (check token)" : "";
      const backoffText = shouldBackoff
        ? `; backing off ${Math.round(delay / 1000)}s`
        : "; not retrying automatically";
      // Drain the body so the connection can be reused; never log its content.
      await response.text().catch(() => {});
      this.logger.error(`POST ${endpoint}: HTTP ${response.status}${hint}${backoffText}`);
      return {
        ok: false,
        status: response.status,
        error: `HTTP ${response.status}`,
        retryable,
      };
    }

    this.backoff.reset();

    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    return { ok: true, status: response.status, data };
  }

  /**
   * GET one file (an outbox attachment) with the same bearer token as `post`
   * and stream it to `destPath`, enforcing `maxBytes` while writing.
   *
   * Never throws and never touches the post backoff: a bad attachment must not
   * delay the next heartbeat or job. A partial file is removed on failure.
   *
   * @returns {Promise<{ok: true, bytes: number} | {ok: false, error: string}>}
   */
  async download(url, destPath, { maxBytes = 25 * 1024 * 1024, timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}) {
    let response;
    try {
      response = await fetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "User-Agent": `leadfinder-bridge/${this.version}`,
          Accept: "application/octet-stream",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return { ok: false, error: describeNetworkError(err) };
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, error: `HTTP ${response.status}` };
    }

    const advertised = Number(response.headers.get("content-length"));
    if (Number.isFinite(advertised) && advertised > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, error: "file too large" };
    }

    if (!response.body) return { ok: false, error: "empty response" };

    let bytes = 0;
    const limiter = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > maxBytes) callback(new Error("file too large"));
        else callback(null, chunk);
      },
    });

    try {
      await pipeline(
        Readable.fromWeb(response.body),
        limiter,
        createWriteStream(destPath, { mode: 0o600 }),
      );
    } catch (err) {
      await rm(destPath, { force: true }).catch(() => {});
      return { ok: false, error: describeNetworkError(err) };
    }

    return { ok: true, bytes };
  }
}
