// Checks this package against the real API. Needs BTM_API_KEY. Exits 1 on any failure.
//   deno run --allow-net --allow-env examples/live_check.ts
import { NoMessageError, TempMailClient } from "../mod.ts";

const key = Deno.env.get("BTM_API_KEY");
if (!key) {
  console.error("BTM_API_KEY is not set; refusing to run a live check that would test nothing.");
  Deno.exit(1);
}
const c = new TempMailClient({ apiKey: key });
let fails = 0;
async function check(name: string, fn: () => Promise<string | void> | string | void) {
  try {
    const d = await fn();
    console.log(`PASS  ${name}${d ? `  (${d})` : ""}`);
  } catch (e) {
    fails++;
    console.log(`FAIL  ${name}: ${e}`);
  }
}
async function timesOut(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    if (e instanceof NoMessageError) return;
    throw e;
  }
  throw new Error("no timeout");
}

await check("usage", async () => `plan ${(await c.getUsage()).plan}`);
await check("key not printable", () => {
  if (String(c).includes(key) || JSON.stringify(c).includes(key) || Deno.inspect(c).includes(key)) {
    throw new Error("leaked");
  }
});
const addr = (await c.createInbox()).address;
await check("create inbox", () => addr);
await check("domains", async () => {
  if (!(await c.getDomains()).length) throw new Error("empty");
});
await check("every filter accepted", async () => {
  await c.listMessages(addr, { from: "a", to: "+x", has_code: true, order: "oldest", limit: 5 });
});
await check(
  "filtered wait times out",
  () => timesOut(c.waitForMessage(addr, { timeout: 3, filters: { subject: "never" } })),
);
await check("unfiltered wait honours 60s", async () => {
  const t = performance.now();
  await timesOut(c.waitForMessage(addr, { timeout: 60 }));
  const s = (performance.now() - t) / 1000;
  if (s < 59) throw new Error("gave up early");
  return `waited ${s.toFixed(0)}s`;
});
await check("delete", () => c.deleteInbox(addr));
await check("delete again", () => c.deleteInbox(addr));
console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
Deno.exit(fails ? 1 : 0);
