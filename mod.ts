/**
 * Disposable email inboxes for automated tests. No dependencies.
 *
 * ```ts
 * import { TempMailClient } from "jsr:@best-tempmail/client";
 *
 * const client = new TempMailClient({ apiKey: Deno.env.get("BTM_API_KEY") });
 * await client.withInbox(async (inbox) => {
 *   await signUp(inbox.address);
 *   const code = await client.waitForCode(inbox.address, { timeout: 60, filters: { subject: "verify" } });
 * });
 * ```
 *
 * @module
 */

export const VERSION = "1.0.0";
export const DEFAULT_BASE_URL = "https://api.best-tempmail.com/v1";

const MAX_SERVER_WAIT = 50;
const POLL_INTERVAL_MS = 2000;
const DEFAULT_BACKOFF = 5; // seconds, when a 429 inside a wait gives no Retry-After
const MAX_BACKOFF = 30; // a longer Retry-After is a real limit: throw it

/** Base class of every error this library throws. */
export class TempMailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** The API answered with a non-2xx status. */
export class ApiError extends TempMailError {
  constructor(
    readonly status: number,
    readonly serverMessage: string,
    readonly requestId?: string,
    readonly retryAfter?: number,
    readonly upgrade?: string,
  ) {
    let text = `best-tempmail: ${status}`;
    if (serverMessage) text += `: ${serverMessage}`;
    if (retryAfter !== undefined) text += ` (retry after ${retryAfter}s)`;
    if (upgrade) text += ` (see ${upgrade})`;
    if (requestId) text += ` [request ${requestId}]`;
    super(text);
  }
  get isNotFound(): boolean {
    return this.status === 404;
  }
  get isRateLimited(): boolean {
    return this.status === 429;
  }
}

/** No matching message arrived within the timeout. */
export class NoMessageError extends TempMailError {}

/** A message arrived, but no code or action link could be found in it. */
export class ExtractionError extends TempMailError {
  constructor(message: string, readonly messageId?: string, readonly confidence?: string) {
    super(message);
  }
}

/** A webhook delivery failed verification. */
export class InvalidSignatureError extends TempMailError {}

export interface Inbox {
  address: string;
  created_at?: string;
  expires_at?: string;
  [key: string]: unknown;
}

export interface MessageSummary {
  id: string;
  from?: string;
  to?: string;
  subject?: string;
  date?: string;
  has_attachments?: boolean;
  [key: string]: unknown;
}

/** Search filters, all optional. Strings match case-insensitively. */
export interface Filters {
  from?: string;
  subject?: string;
  q?: string;
  to?: string;
  body?: string;
  exclude_from?: string;
  exclude_subject?: string;
  attachment_name?: string;
  attachment_type?: string;
  has_attachments?: boolean;
  has_code?: boolean;
  has_link?: boolean;
  since?: string;
  until?: string;
}

export interface ListOptions extends Filters {
  limit?: number;
  offset?: number;
  order?: "newest" | "oldest";
}

export interface WaitOptions {
  /** Seconds, default 60, honoured across as many requests as it takes. */
  timeout?: number;
  filters?: Filters;
}

export interface ClientOptions {
  apiKey?: string;
  baseUrl?: string;
  /** One HTTP request, in seconds. Keep it above 55, the longest a long poll holds. */
  requestTimeout?: number;
}

const FILTER_KEYS = [
  "from",
  "subject",
  "q",
  "to",
  "body",
  "exclude_from",
  "exclude_subject",
  "attachment_name",
  "attachment_type",
  "has_attachments",
  "has_code",
  "has_link",
  "since",
  "until",
] as const;
const PAGING_KEYS = ["limit", "offset", "order"] as const;

/** Percent-encodes all but unreserved characters, so @ and + survive a path. */
export function esc(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function buildQuery(opts: Record<string, unknown> | undefined, allowed: readonly string[]): [string, string][] {
  const o = opts ?? {};
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) throw new TypeError(`unknown option: ${k}`);
  }
  const out: [string, string][] = [];
  for (const k of allowed) {
    const v = o[k];
    if (v === undefined || v === null || v === "") continue;
    let s: string;
    if (k === "has_attachments" || k === "has_code" || k === "has_link") {
      if (typeof v !== "boolean") throw new TypeError(`${k} must be true or false`);
      s = String(v);
    } else if (k === "limit") {
      if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 200) {
        throw new RangeError("limit must be between 1 and 200");
      }
      s = String(v);
    } else if (k === "offset") {
      if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 5000) {
        throw new RangeError("offset must be between 0 and 5000");
      }
      s = String(v);
    } else if (k === "order") {
      if (v !== "newest" && v !== "oldest") throw new RangeError("order must be newest or oldest");
      s = v;
    } else {
      s = String(v);
      if (s.length > 200) throw new RangeError(`${k} is longer than 200 characters`);
    }
    out.push([k, s]);
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const str = (o: unknown, k: string): string | undefined => {
  const v = (o as Record<string, unknown> | null)?.[k];
  return typeof v === "string" ? v : undefined;
};

export class TempMailClient {
  readonly #apiKey?: string;
  readonly baseUrl: string;
  readonly requestTimeout: number;

  constructor(options: ClientOptions = {}) {
    this.#apiKey = options.apiKey || undefined;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.requestTimeout = options.requestTimeout ?? 90;
  }

  /** Never contains the key: test output and CI logs are not private. */
  toString(): string {
    return `TempMailClient(${this.baseUrl}, key=${this.#apiKey ? "set" : "none"})`;
  }
  toJSON(): Record<string, unknown> {
    return { baseUrl: this.baseUrl, key: this.#apiKey ? "set" : "none" };
  }
  [Symbol.for("Deno.customInspect")](): string {
    return this.toString();
  }

  /** The plain HTTP layer. Throws ApiError for any non-2xx answer. */
  async request(method: string, path: string, query: [string, string][] = [], body?: unknown): Promise<Response> {
    let url = this.baseUrl + path;
    if (query.length) url += "?" + query.map(([k, v]) => `${esc(k)}=${esc(v)}`).join("&");
    const headers: Record<string, string> = {
      "accept": "application/json",
      "user-agent": `best-tempmail-deno/${VERSION}`,
    };
    if (this.#apiKey) headers["x-api-key"] = this.#apiKey;
    let payload: string | undefined;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      headers["content-type"] = "application/json";
    }
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: payload,
        redirect: "manual",
        signal: AbortSignal.timeout(this.requestTimeout * 1000),
      });
    } catch (e) {
      throw new TempMailError(`best-tempmail: ${method} ${path}: ${(e as Error).message}`);
    }
    if (res.status < 200 || res.status > 299) {
      const raw = await res.text();
      let p: unknown = null;
      try {
        p = JSON.parse(raw);
        if (typeof p !== "object" || Array.isArray(p)) p = null;
      } catch { /* not JSON */ }
      let msg = str(p, "error") ?? str(p, "message");
      if (msg === undefined) {
        msg = raw.trim();
        if (msg.length > 200) msg = msg.slice(0, 200) + "...";
      }
      const rid = str(p, "request_id") ?? res.headers.get("x-request-id") ?? undefined;
      const ra = res.headers.get("retry-after");
      const retry = ra !== null && /^\d+$/.test(ra.trim()) ? Number(ra) : undefined;
      throw new ApiError(res.status, msg, rid, retry, str(p, "upgrade"));
    }
    return res;
  }

  async #call<T = Record<string, unknown>>(
    method: string,
    path: string,
    query?: [string, string][],
    body?: unknown,
  ): Promise<T> {
    const res = await this.request(method, path, query, body);
    const raw = await res.text();
    if (!raw.trim()) return {} as T;
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw new TempMailError(`best-tempmail: ${method} ${path} returned something that is not JSON`);
    }
  }

  // ---------------------------------------------------------------- inboxes

  async createInbox(options: { username?: string; domain?: string; lifetimeMinutes?: number } = {}): Promise<Inbox> {
    const body: Record<string, unknown> = {};
    if (options.username) body.username = options.username;
    if (options.domain) body.domain = options.domain;
    if (options.lifetimeMinutes) body.lifetime_minutes = options.lifetimeMinutes;
    const j = await this.#call<Inbox>("POST", "/inboxes", [], Object.keys(body).length ? body : undefined);
    if (!str(j, "address")) throw new TempMailError("best-tempmail: inbox created but the response carried no address");
    return j;
  }

  async createInboxes(count: number, domain?: string): Promise<Record<string, unknown>> {
    if (!Number.isInteger(count) || count < 1 || count > 50) throw new RangeError("count must be between 1 and 50");
    return await this.#call("POST", "/inboxes/bulk", [], domain ? { count, domain } : { count });
  }

  async getInbox(address: string): Promise<Inbox> {
    return await this.#call<Inbox>("GET", `/inboxes/${esc(address)}`);
  }

  /** Deleting an inbox that is already gone is not an error. */
  async deleteInbox(address: string): Promise<void> {
    try {
      await this.#call("DELETE", `/inboxes/${esc(address)}`);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e;
    }
  }

  async getDomains(): Promise<string[]> {
    const j = await this.#call<{ domains?: string[] }>("GET", "/domains");
    return j.domains ?? [];
  }

  /** Creates an inbox, runs fn, and deletes the inbox afterwards even if fn throws. */
  async withInbox<T>(
    fn: (inbox: Inbox) => Promise<T> | T,
    options?: { username?: string; domain?: string; lifetimeMinutes?: number },
  ): Promise<T> {
    const inbox = await this.createInbox(options);
    try {
      return await fn(inbox);
    } finally {
      await this.deleteInbox(inbox.address).catch(() => {});
    }
  }

  // --------------------------------------------------------------- messages

  /** An unknown option throws, so a typo never quietly matches everything. */
  async listMessages(
    address: string,
    options: ListOptions = {},
  ): Promise<{ messages: MessageSummary[]; has_more?: boolean; [key: string]: unknown }> {
    const q = buildQuery(options as Record<string, unknown>, [...PAGING_KEYS, ...FILTER_KEYS]);
    return await this.#call("GET", `/inboxes/${esc(address)}/messages`, q);
  }

  async getMessage(address: string, id: string): Promise<Record<string, unknown>> {
    const j = await this.#call<{ message: Record<string, unknown> }>(
      "GET",
      `/inboxes/${esc(address)}/messages/${esc(id)}`,
    );
    return j.message;
  }

  async getOtp(address: string, id: string): Promise<Record<string, unknown>> {
    return await this.#call("GET", `/inboxes/${esc(address)}/messages/${esc(id)}/otp`);
  }

  async getLinks(address: string, id: string): Promise<Record<string, unknown>> {
    return await this.#call("GET", `/inboxes/${esc(address)}/messages/${esc(id)}/links`);
  }

  async downloadAttachment(address: string, id: string, index: number): Promise<Uint8Array> {
    if (!Number.isInteger(index) || index < 0) throw new RangeError("attachment index must not be negative");
    const res = await this.request("GET", `/inboxes/${esc(address)}/messages/${esc(id)}/attachments/${index}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  // ------------------------------------------------------------------ waits

  /**
   * Waits for a message. Looks at mail that ALREADY arrived first: the long
   * poll signals mail arriving and cannot see a message that landed before
   * the call. With a filter it polls the listing, because the long poll cannot
   * filter. The timeout is the caller's, across as many requests as it takes.
   */
  async waitForMessage(address: string, options: WaitOptions = {}): Promise<MessageSummary> {
    const timeout = options.timeout ?? 60;
    const q = buildQuery(options.filters as Record<string, unknown>, FILTER_KEYS);
    const filtered = q.length > 0;
    q.push(["limit", "1"]);
    const path = `/inboxes/${esc(address)}`;
    const start = performance.now();
    const deadline = start + timeout * 1000;

    // A short 429 inside a wait (for example too many waits open on one key)
    // means "try again in a moment", not "give up". Longer limits still throw.
    // Resolves to undefined after pausing when the server said it is busy.
    const attempt = async <T>(p: string, query: [string, string][]): Promise<T | undefined> => {
      try {
        return await this.#call<T>("GET", p, query);
      } catch (e) {
        const pause = e instanceof ApiError ? (e.retryAfter ?? DEFAULT_BACKOFF) : Infinity;
        if (!(e instanceof ApiError) || e.status !== 429 || pause > MAX_BACKOFF) throw e;
        const left = deadline - performance.now();
        if (left > 0) await sleep(Math.min(left, pause * 1000));
        return undefined;
      }
    };

    const first = await attempt<{ messages?: MessageSummary[] }>(`${path}/messages`, q);
    if (first?.messages?.length) return first.messages[0];

    while (performance.now() < deadline) {
      const left = deadline - performance.now();
      if (filtered) {
        await sleep(Math.min(left, POLL_INTERVAL_MS));
        const page = await attempt<{ messages?: MessageSummary[] }>(`${path}/messages`, q);
        if (page?.messages?.length) return page.messages[0];
      } else {
        const secs = Math.max(1, Math.min(MAX_SERVER_WAIT, Math.ceil(left / 1000)));
        const w = await attempt<{ message?: MessageSummary | null; timed_out?: boolean }>(`${path}/wait`, [
          ["timeout", String(secs)],
        ]);
        if (w && w.timed_out !== true && w.message && typeof w.message === "object") return w.message;
      }
    }
    const waited = ((performance.now() - start) / 1000).toFixed(1);
    throw new NoMessageError(`best-tempmail: no matching message arrived at ${address} within ${waited}s`);
  }

  async waitForOtp(address: string, options: WaitOptions = {}): Promise<Record<string, unknown>> {
    const m = await this.waitForMessage(address, options);
    return await this.getOtp(address, m.id);
  }

  /** Throws ExtractionError rather than returning an empty code. */
  async waitForCode(address: string, options: WaitOptions = {}): Promise<string> {
    const r = await this.waitForOtp(address, options);
    const code = str(r, "code");
    if (code) return code;
    const id = str(r, "message_id");
    throw new ExtractionError(
      `best-tempmail: message ${id} arrived but no verification code could be extracted from it`,
      id,
      str(r, "confidence"),
    );
  }

  async waitForActionUrl(address: string, options: WaitOptions = {}): Promise<string> {
    const m = await this.waitForMessage(address, options);
    const l = await this.getLinks(address, m.id);
    const url = str(l, "action_url");
    if (url) return url;
    const id = str(l, "message_id");
    throw new ExtractionError(
      `best-tempmail: message ${id} arrived but no clear call-to-action link was found in it`,
      id,
      str(l, "confidence"),
    );
  }

  async getUsage(): Promise<Record<string, unknown>> {
    return await this.#call("GET", "/usage");
  }

  async getHealth(): Promise<Record<string, unknown>> {
    return await this.#call("GET", "/health");
  }
}

// ------------------------------------------------------------------ webhooks

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/**
 * Verifies a webhook delivery and returns the decoded event. `body` MUST be
 * the raw body exactly as received. `tolerance` 0 skips the replay check
 * (tests only); the default is 300 seconds.
 */
export async function verifyWebhook(
  secret: string,
  timestamp: string,
  signature: string,
  body: string | Uint8Array,
  tolerance = 300,
): Promise<Record<string, unknown>> {
  if (!secret) throw new TypeError("a signing secret is required");
  if (!timestamp || !signature) throw new InvalidSignatureError("best-tempmail: missing timestamp or signature");
  const enc = new TextEncoder();
  const bodyBytes = typeof body === "string" ? enc.encode(body) : body;
  const ts = enc.encode(timestamp + ".");
  const data = new Uint8Array(ts.length + bodyBytes.length);
  data.set(ts);
  data.set(bodyBytes, ts.length);
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const expected = toBase64(new Uint8Array(await crypto.subtle.sign("HMAC", key, data)));
  const comma = signature.indexOf(",");
  const provided = (comma >= 0 ? signature.slice(comma + 1) : signature).trim();
  // Constant time once the lengths match.
  let diff = expected.length === provided.length ? 0 : 1;
  if (diff === 0) {
    for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ provided.charCodeAt(i);
  }
  if (diff !== 0) throw new InvalidSignatureError("best-tempmail: webhook signature does not match");
  if (tolerance > 0) {
    const t = Number(timestamp);
    if (!Number.isFinite(t)) throw new InvalidSignatureError("best-tempmail: timestamp is not a unix time");
    if (Math.abs(Date.now() / 1000 - t) > tolerance) {
      throw new InvalidSignatureError("best-tempmail: timestamp outside the tolerance");
    }
  }
  const text = typeof body === "string" ? body : new TextDecoder().decode(body);
  try {
    return JSON.parse(text);
  } catch {
    throw new InvalidSignatureError("best-tempmail: body is not JSON");
  }
}
