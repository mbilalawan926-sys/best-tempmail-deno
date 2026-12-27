# best-tempmail for Deno

Disposable email inboxes for automated tests. Create a throwaway address, wait for the email, and get the verification
code or the link to click. No dependencies.

```ts
import { TempMailClient } from "jsr:@best-tempmail/client";

const client = new TempMailClient({ apiKey: Deno.env.get("BTM_API_KEY") });

await client.withInbox(async (inbox) => { // deleted afterwards, even if this throws
  await signUp(inbox.address);
  const code = await client.waitForCode(inbox.address, { timeout: 60, filters: { subject: "verify" } });
});
```

Run with `--allow-net --allow-env`. Get a key at [best-tempmail.com/api](https://best-tempmail.com/api). Without one the
free tier applies.

## What the wait does right

- It looks at mail that **already arrived** before long-polling, so a fast email is never missed.
- With a filter it polls the listing instead, because the long poll cannot filter.
- The timeout is yours: it keeps waiting across as many 50-second polls as it takes.
- `waitForCode` throws `ExtractionError` if the mail held no code, rather than returning "".

## Search

```ts
await client.listMessages(address, {
  from: "github",
  subject: "verify",
  to: "+signup",
  body: "click",
  exclude_from: "newsletter",
  attachment_type: "pdf",
  has_code: true,
  order: "oldest",
  limit: 50,
});
```

An unknown option throws, so a typo never quietly matches everything.

## Errors

`ApiError` has `status`, `serverMessage`, `requestId`, `retryAfter`, `isNotFound` and `isRateLimited`. `NoMessageError`
means nothing matched in time. Deleting an inbox that is already gone is not an error. Printing the client, in any form,
never shows your key.

## Webhooks

```ts
import { verifyWebhook } from "jsr:@best-tempmail/client";

// timestamp and signature come from the delivery's headers
const event = await verifyWebhook(secret, timestamp, signature, await req.text());
```

Pass the raw body exactly as received. It throws `InvalidSignatureError` on a bad signature or a timestamp more than 5
minutes off.

## Tests

```sh
python3 tests/mock_server.py 8765 &
deno task test
```

MIT licensed.
