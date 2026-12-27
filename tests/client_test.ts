// Needs tests/mock_server.py running: python3 tests/mock_server.py 8765 &
// deno test --allow-net --allow-env tests/
import {
  ApiError,
  ExtractionError,
  InvalidSignatureError,
  type MessageSummary,
  NoMessageError,
  TempMailClient,
  verifyWebhook,
} from "../mod.ts";

const MOCK = Deno.env.get("BTM_MOCK_URL") ?? "http://127.0.0.1:8765";
const ADDR = "nepu+signup@linsal.site";
const KEY = "test-key-0000";

// Plain asserts, so the tests need nothing from the network.
function eq<T>(a: T, b: T, what = "value") {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
  }
}
async function rejects<E extends Error>(fn: () => Promise<unknown>, cls: new (...a: never[]) => E): Promise<E> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof cls) return e;
    throw new Error(`expected ${cls.name}, got ${e}`);
  }
  throw new Error(`expected ${cls.name}, nothing was thrown`);
}

type Resp = { status: number; json?: unknown; text?: string; headers?: Record<string, string> };
const route = (method: string, path_suffix: string, ...responses: Resp[]) => ({ method, path_suffix, responses });
async function reset(...routes: unknown[]) {
  await (await fetch(`${MOCK}/__mock/reset`, { method: "POST", body: JSON.stringify({ routes }) })).text();
}
type Req = {
  method: string;
  path: string;
  raw_path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: string;
};
async function requests(): Promise<Req[]> {
  return await (await fetch(`${MOCK}/__mock/requests`)).json();
}
async function waited(): Promise<number> {
  return (await requests()).filter((r) => r.path.endsWith("/wait")).length;
}

const summary: MessageSummary = {
  id: "m1",
  from: "Shop <no@shop.com>",
  subject: "Your code",
  date: "2026-12-27T10:00:00.000Z",
  has_attachments: false,
  to: ADDR,
};
const listing = (...messages: MessageSummary[]): Resp => ({
  status: 200,
  json: { messages, has_more: false, scanned: messages.length, scan_limit_reached: false },
});

const c = new TempMailClient({ apiKey: KEY, baseUrl: `${MOCK}/v1` });

Deno.test("createInbox sends no body when nothing is set, only set fields otherwise", async () => {
  await reset(route("POST", "/inboxes", { status: 201, json: { address: "a@b.site" } }));
  eq((await c.createInbox()).address, "a@b.site");
  await c.createInbox({ domain: "linsal.site", lifetimeMinutes: 60 });
  const r = await requests();
  eq(r[0].body, "");
  eq(JSON.parse(r[1].body), { domain: "linsal.site", lifetime_minutes: 60 });
});

Deno.test("plus-addressed address survives the path", async () => {
  await reset(route("GET", "", { status: 200, json: { address: ADDR } }));
  await c.getInbox(ADDR);
  eq((await requests())[0].raw_path, "/v1/inboxes/nepu%2Bsignup%40linsal.site");
});

Deno.test("delete: 404 is success, 500 is not", async () => {
  await reset(route("DELETE", "", { status: 404, json: { error: "gone" } }));
  await c.deleteInbox(ADDR);
  await reset(route("DELETE", "", { status: 500, json: { error: "boom" } }));
  await rejects(() => c.deleteInbox(ADDR), ApiError);
});

Deno.test("list sends every filter and nothing else", async () => {
  await reset(route("GET", "/messages", listing()));
  await c.listMessages(ADDR, {
    limit: 20,
    offset: 40,
    order: "oldest",
    from: "github",
    subject: "verify",
    q: "confirm",
    to: "+signup",
    body: "click",
    exclude_from: "news",
    exclude_subject: "welcome",
    attachment_name: "invoice",
    attachment_type: "pdf",
    has_attachments: false,
    has_code: true,
    has_link: false,
    since: "2026-12-27T10:00:00Z",
    until: "2026-12-28T00:00:00Z",
  });
  const want: Record<string, string> = {
    limit: "20",
    offset: "40",
    order: "oldest",
    from: "github",
    subject: "verify",
    q: "confirm",
    to: "+signup",
    body: "click",
    exclude_from: "news",
    exclude_subject: "welcome",
    attachment_name: "invoice",
    attachment_type: "pdf",
    has_attachments: "false",
    has_code: "true",
    has_link: "false",
    since: "2026-12-27T10:00:00Z",
    until: "2026-12-28T00:00:00Z",
  };
  const got = (await requests())[0].query;
  eq(Object.keys(got).sort(), Object.keys(want).sort());
  for (const k in want) eq(got[k], want[k], k);
  // deno-lint-ignore no-explicit-any
  await rejects(() => c.listMessages(ADDR, { frmo: "typo" } as any), TypeError);
  await rejects(() => c.listMessages(ADDR, { limit: 0 }), RangeError);
  // deno-lint-ignore no-explicit-any
  await rejects(() => c.listMessages(ADDR, { has_code: "yes" as any }), TypeError);
});

Deno.test("getMessage reads the nested message and attachment shape", async () => {
  await reset(route("GET", "/m1", {
    status: 200,
    json: {
      success: true,
      message: {
        id: "m1",
        text: "hi",
        attachments: [{
          index: 0,
          filename: "a.pdf",
          mime: "application/pdf",
          size: 1234,
          downloadable: false,
          requires_plan: "pro",
        }],
      },
    },
  }));
  const m = await c.getMessage(ADDR, "m1") as { text: string; attachments: { mime: string }[] };
  eq(m.text, "hi");
  eq(m.attachments[0].mime, "application/pdf");
});

const refuse = (...msgs: MessageSummary[]) =>
  reset(
    route("GET", "/wait", { status: 500, text: "this mock refuses the long poll" }),
    route("GET", "/otp", { status: 200, json: { message_id: "m1", code: "482913", confidence: "high" } }),
    route("GET", "/messages", listing(...msgs)),
  );

Deno.test("guard: the mock really refuses the long poll", async () => {
  await refuse();
  await rejects(() => c.waitForMessage(ADDR, { timeout: 1 }), ApiError);
});

Deno.test("waitForMessage finds mail that had already arrived", async () => {
  await refuse(summary);
  eq((await c.waitForMessage(ADDR, { timeout: 5 })).id, "m1");
  eq(await waited(), 0, "/wait calls");
});

Deno.test("waitForCode finds mail that had already arrived", async () => {
  await refuse(summary);
  eq(await c.waitForCode(ADDR, { timeout: 5 }), "482913");
  eq(await waited(), 0, "/wait calls");
});

Deno.test("unfiltered wait long-polls when the inbox is empty", async () => {
  await reset(route("GET", "/wait", { status: 200, json: { message: summary } }), route("GET", "/messages", listing()));
  eq((await c.waitForMessage(ADDR, { timeout: 5 })).id, "m1");
  const w = (await requests()).filter((r) => r.path.endsWith("/wait"));
  eq(w.length, 1);
  eq(w[0].query.timeout, "5");
});

Deno.test("filtered wait never long-polls", async () => {
  await reset(
    route("GET", "/wait", { status: 500, text: "no" }),
    route("GET", "/messages", listing(), listing(summary)),
  );
  eq((await c.waitForMessage(ADDR, { timeout: 10, filters: { subject: "code", has_code: true } })).id, "m1");
  const r = await requests();
  const last = r[r.length - 1];
  eq(last.query.subject, "code");
  eq(last.query.has_code, "true");
  eq(last.query.limit, "1");
  eq(await waited(), 0, "/wait calls");
});

Deno.test("honours the timeout across several long polls", async () => {
  await reset(
    route("GET", "/wait", { status: 200, json: { message: null, timed_out: true } }),
    route("GET", "/messages", listing()),
  );
  const t = performance.now();
  await rejects(() => c.waitForMessage(ADDR, { timeout: 2.5 }), NoMessageError);
  if (performance.now() - t < 2400) throw new Error("gave up early");
  if ((await waited()) < 2) throw new Error("expected more than one long poll");
});

Deno.test("a short 429 during a wait pauses and keeps waiting; a long one throws", async () => {
  await reset(
    route(
      "GET",
      "/wait",
      { status: 429, json: { error: "Too many concurrent wait requests." }, headers: { "Retry-After": "1" } },
      { status: 200, json: { message: summary } },
    ),
    route("GET", "/messages", listing()),
  );
  let t = performance.now();
  eq((await c.waitForMessage(ADDR, { timeout: 10 })).id, "m1");
  if (performance.now() - t < 900) throw new Error("did not pause");
  eq(await waited(), 2, "/wait calls");
  await reset(
    route("GET", "/wait", { status: 429, json: { error: "Daily limit reached." }, headers: { "Retry-After": "3600" } }),
    route("GET", "/messages", listing()),
  );
  t = performance.now();
  const e = await rejects(() => c.waitForMessage(ADDR, { timeout: 10 }), ApiError);
  eq(e.status, 429);
  if (performance.now() - t >= 2000) throw new Error("should not have waited");
});

Deno.test("waitForCode throws when no code could be extracted", async () => {
  await reset(
    route("GET", "/otp", { status: 200, json: { message_id: "m1", code: null, confidence: "none" } }),
    route("GET", "/messages", listing(summary)),
  );
  const e = await rejects(() => c.waitForCode(ADDR, { timeout: 2 }), ExtractionError);
  eq(e.messageId, "m1");
});

Deno.test("API error carries status, message, request id and retry-after", async () => {
  await reset(route("GET", "/usage", {
    status: 429,
    json: { error: "Slow down.", request_id: "req_1" },
    headers: { "Retry-After": "30" },
  }));
  let e = await rejects(() => c.getUsage(), ApiError);
  eq(e.status, 429);
  eq(e.retryAfter, 30);
  eq(e.requestId, "req_1");
  if (!e.message.includes("429: Slow down.")) throw new Error(e.message);
  await reset(
    route("GET", "/health", { status: 502, text: "<html>Bad Gateway</html>", headers: { "X-Request-ID": "edge-9" } }),
  );
  e = await rejects(() => c.getHealth(), ApiError);
  if (!e.message.includes("Bad Gateway")) throw new Error(e.message);
  eq(e.requestId, "edge-9");
});

Deno.test("sends the key, keyless sends none, the key is never printable", async () => {
  await reset(route("GET", "/usage", { status: 200, json: { plan: "free" } }));
  await c.getUsage();
  await new TempMailClient({ baseUrl: `${MOCK}/v1` }).getUsage();
  const r = await requests();
  eq(r[0].headers["x-api-key"], KEY);
  eq(r[1].headers["x-api-key"], undefined);
  if (!r[0].headers["user-agent"].startsWith("best-tempmail-deno/")) throw new Error("user agent");
  for (const s of [String(c), JSON.stringify(c), Deno.inspect(c)]) {
    if (s.includes(KEY)) throw new Error("key leaked: " + s);
  }
});

Deno.test("verifies webhook signatures", async () => {
  const body =
    '{"event":"message.received","timestamp":1766829600,"address":"a@b.site","message":{"id":"m1","subject":"Hi"}}';
  const sig = "v1,EQb7/NtzC0YwoxYyuSJqowVb4/YJYDvErWCVykNThJM=";
  const ev = await verifyWebhook("whsec_test", "1766829600", sig, body, 0) as { message: { subject: string } };
  eq(ev.message.subject, "Hi");
  await verifyWebhook("whsec_test", "1766829600", sig, new TextEncoder().encode(body), 0);
  await rejects(
    () => verifyWebhook("whsec_test", "1766829600", sig, body.replace("Hi", "Ho"), 0),
    InvalidSignatureError,
  );
  await rejects(() => verifyWebhook("whsec_test", "1766829600", sig, body), InvalidSignatureError);
  await rejects(() => verifyWebhook("other", "1766829600", sig, body, 0), InvalidSignatureError);
});
