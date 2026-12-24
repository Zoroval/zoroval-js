# zoroval

Traces of your LLM app, grouped as whole conversations. Works on Node.js 18+, Next.js, Vercel Edge and Cloudflare Workers.

```sh
npm install zoroval
```

## Start

Set your ingest key as `ZOROVAL_INGEST_KEY` (or pass `apiKey`), then call `init()` once when your app starts.

```ts
import * as zoroval from "zoroval";

zoroval.init();
```

Without a key, `init()` does nothing and your app runs as before.

## OpenAI

Wrap your OpenAI client once. Use it exactly as before: every chat completion and response becomes a span inside the
current turn, with the model, token counts, messages and tool calls. Streaming works the same way.

```ts
import OpenAI from "openai";

const openai = zoroval.wrapOpenAI(new OpenAI());
```

## Anthropic

Wrap your Anthropic client the same way. `messages.create()`, `messages.parse()` and `messages.stream()` are traced,
with thinking, tool calls, server tools (web search, web fetch, code execution) and their results, citations and
cache token counts.

```ts
import Anthropic from "@anthropic-ai/sdk";

const anthropic = zoroval.wrapAnthropic(new Anthropic());
```

## Conversations and turns

Wrap the code that handles one chat message in `conversation()` and `turn()`. Every turn inside one
`conversation()` joins the same conversation in Zoroval.

```ts
export async function handleMessage(chatId: string, userId: string, text: string) {
  return zoroval.conversation(chatId, { userId }, () =>
    zoroval.turn({ input: text }, async (turn) => {
      const reply = await openai.chat.completions.create({
        model: "gpt-5",
        messages: [{ role: "user", content: text }],
      });
      const answer = reply.choices[0].message.content;
      turn.setOutput(answer);
      return answer;
    }));
}
```

Both return whatever your function returns, and errors from your code pass through unchanged.

Add detail inside a turn with `step()` and `tool()`. A `tool()` run is matched to the tool call the model asked for:

```ts
await zoroval.step("retrieve", async (step) => {
  step.setOutput(await search(text));
});

await zoroval.tool("get_weather", { arguments: { city } }, async (tool) => {
  tool.setOutput(await getWeather(city));
});
```

`zoroval.trace("nightly-job", fn)` does the same for a run that is not a chat, such as an agent or a batch job.
Use the three scopes to separate traffic cleanly:

- `zoroval.conversation(chatId, fn)` groups multi-turn chats into one trace.
- `zoroval.trace(name, fn)` marks non-chat runs (agents, batch jobs, background pipelines) as `not_chat`.
- `zoroval.ignore(fn)` suppresses tracing inside `fn`, even inside an active `conversation()`, for internal helpers or fire-and-forget calls you do not want recorded. (Requires `AsyncLocalStorage`, so on Cloudflare Workers enable `nodejs_als`.)

`setUser()`, `setTags()` and `setMetadata()` add details to the current turn.

```ts
await zoroval.ignore(() =>
  openai.chat.completions.create({
    model: "gpt-5-mini",
    messages: [{ role: "user", content: "classify intent" }],
  }),
);
```

By default, bare LLM calls made outside `conversation()`, `turn()`, or `trace()` are still captured. Set `captureUngrouped: false` (or `ZOROVAL_CAPTURE_UNGROUPED=false`) to skip bare calls while still capturing anything inside `conversation()`, `turn()`, `trace()`, `step()`, `tool()`, or requests carrying a `conversation` / `previous_response_id`. Skipped calls are counted in `zoroval.status().skippedUngrouped`.

### Automated runs

Pass `kind: "automated"` (also accepts `"scheduled"` or `"test"`, case-insensitive) on `conversation()`, `turn()`, or `trace()` to emit `zoroval.run.kind = "automated"` on spans inside the scope without setting `zoroval.test`:

```ts
await zoroval.conversation(runId, { kind: "automated" }, () =>
  zoroval.turn({ input: text }, async (turn) => { /* ... */ }));
```

## Plain `fetch`

If you call OpenAI with `fetch` instead of the `openai` package, use `wrapFetch()`. Calls to the OpenAI API are traced;
every other call goes through untouched.

```ts
const tracedFetch = zoroval.wrapFetch();

const response = await tracedFetch("https://api.openai.com/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
  body: JSON.stringify({ model: "gpt-5", messages }),
});
```

For an OpenAI-compatible endpoint, list its base URL: `zoroval.wrapFetch(fetch, { baseURLs: ["https://llm.example.com/v1"] })`.

## Cloudflare Workers

Wrap your exported handler object or `WorkerEntrypoint` class. `withZoroval()` reads `ZOROVAL_INGEST_KEY` (and the other `ZOROVAL_*` settings) from your
Worker's bindings and sends the trace after the response, including streamed responses.

```ts
export default zoroval.withZoroval({
  async fetch(request: Request, env: Env) {
    const openai = zoroval.wrapFetch();
    // ... handle the request
  },
});
```

Add the `nodejs_als` (or `nodejs_compat`) compatibility flag to `wrangler.toml` so that turns can be grouped into
conversations. Keep the key in a secret: `npx wrangler secret put ZOROVAL_INGEST_KEY`.

## Next.js and Vercel

On Node.js, spans are sent in the background and when the process exits. On serverless and edge routes, ask the platform
to send them after the response:

```ts
import { after } from "next/server";
import * as zoroval from "zoroval";

export async function POST(request: Request) {
  after(() => zoroval.flush());
  // ... handle the request
}
```

Outside Next.js on Vercel, use `waitUntil(zoroval.flush())` from `@vercel/functions`.

`await zoroval.flush()` also works anywhere you want everything sent before moving on, and `await zoroval.shutdown()`
sends what is left and stops.

## Command line

`npx zoroval` connects a project and checks it.

```sh
npx zoroval login     # sign in in your browser; the key is saved to a file git ignores
npx zoroval doctor    # send a test trace and check that it arrives
```

`login` saves the key as `ZOROVAL_INGEST_KEY` in `.dev.vars` for a Cloudflare Worker, `.env.local` for a
Next.js app and `.env` otherwise. It refuses a file that git tracks or does not ignore, so the key is never
committed. Pick another file with `--file <path>` (the same as `--env-file`; on Node 20.6 or newer use `--file`,
because Node reads `--env-file` itself and stops when that file does not exist yet).

For production deployments, set `ZOROVAL_INGEST_KEY` in your host's secret manager (`wrangler secret put ZOROVAL_INGEST_KEY` for Cloudflare Workers, or project environment variables on Vercel). If you want a separate key or project for production, run `npx zoroval login --file <path>` into a separate git-ignored file (add `--replace` to overwrite an existing key in that file).

`doctor` also checks that a Cloudflare Worker has the `nodejs_als` or `nodejs_compat` flag, and
`npx zoroval doctor --wait 60` waits for your first real trace. `npx zoroval detect` lists what your project
uses (add `--json` for a machine-readable report) and `npx zoroval logout` removes what `login` wrote. None of
them prints your key or any value from your env files.

## Performance and reliability

Tracing is non-blocking and fail-open. On the request path, the SDK captures message references and returns immediately (`wrapFetch` hands back the `Response` as soon as `fetch` resolves). Trace serialization, built-in redaction, and HTTP delivery happen after the call. Under sustained backpressure or network outages, the oldest queued traces are dropped rather than blocking your app, and counted in `zoroval.status()`.

Runtime notes:

- **Node.js:** Serialization and built-in redaction run asynchronously on the event loop in short slices so requests stay responsive.
- **Cloudflare Workers and Vercel Edge:** Background work runs inside `flush()` (via `waitUntil` or Next.js `after()`) after the response is returned, and counts toward the platform's request CPU budget.
- **Custom `redact` functions:** User-supplied `redact` callbacks run synchronously on the call path (so they can read request state) and add their own execution time to the call.

Each model call span records `zoroval.sdk.overhead_us` (microseconds spent in the SDK on the call path; on Cloudflare Workers and Vercel Edge, where the runtime clock does not advance during synchronous execution, this is typically 0).

## Privacy

Prompts, outputs, and tool calls are sent as captured unless redaction is enabled.

**Built-in redaction** is off by default. Enable it with:

```ts
zoroval.init({ redact: "basic" });
```

Before data leaves your app, built-in redaction replaces the following patterns in-process:

| Pattern | Label |
| --- | --- |
| Luhn-validated payment card numbers (13 to 19 digits) | `[CARD]` |
| Email addresses | `[EMAIL]` |
| International phone numbers with `+` and country code (e.g., `+91 98765 43210`), plus 10-digit Indian mobile numbers when preceded by a phone label or stored under a phone-related key | `[PHONE]` |
| Verhoeff-validated 12-digit Aadhaar numbers | `[AADHAAR]` |
| PAN numbers | `[PAN]` |
| Known API keys and tokens (OpenAI, Anthropic, Stripe, Razorpay, GitHub, GitLab, AWS, Slack, Google, Hugging Face, npm, SendGrid, Zoroval), JWTs, bearer tokens, and private keys | `[SECRET]` |

Matches handle spaces, hyphens, line breaks, and full-width or Indian-script digits. Bare numeric IDs without phone context (such as `{ id: "9876543210" }`) and 12-digit identifiers under order/tracking keys (such as `orderId`, `pnr`, `invoice`, `awb`, `tracking`) are preserved. Numeric values are left untouched unless stored under a phone, card, or Aadhaar key.

Pattern-based redaction does not detect names, street addresses, health records, bank accounts, UPI IDs, or local landlines without a country code. Because matching is pattern-based, unusual formats may be missed and IDs matching card or Aadhaar checksums may be redacted.

**Custom redaction:** Pass `zoroval.init({ redact: fn })` to scrub prompts, outputs, and tool calls with your own function, or `zoroval.init({ redact: ["basic", fn] })` to run built-in redaction first. If `fn` throws or returns `null`, that field is dropped rather than sent raw.

- Built-in redaction also applies to metadata and error messages. Conversation IDs, tags, and span names are sent as provided.
- User IDs are sent as provided (trimmed) by default. Set `hashUserId: true` (or `ZOROVAL_HASH_USER_ID=true`) to hash user IDs locally with HMAC-SHA256 as `u_<16 hex>` before they leave your app, using a stable salt from `userIdSalt` / `ZOROVAL_USER_ID_SALT` (defaults to `"zoroval:user_id:v1"`, independent of your ingest key). Already-hashed `u_<16 hex>` values pass through unchanged.
- When no explicit `userId` is set on the active conversation or turn, OpenAI `user` or `safety_identifier` and Anthropic `metadata.user_id` are used as fallbacks (and hashed when `hashUserId` is enabled). An explicit `userId` always wins.
- Redaction runs in-process (zero overhead when disabled). See [Performance and reliability](#performance-and-reliability).

## Options

| Option | Environment variable | |
| --- | --- | --- |
| `apiKey` | `ZOROVAL_INGEST_KEY` | Your ingest key. |
| `serviceName` | `ZOROVAL_SERVICE_NAME` | Name of your service. |
| `environment` | `ZOROVAL_ENVIRONMENT` | For example `production`. |
| `release` | `ZOROVAL_RELEASE` | Your app version. |
| `redact` | | `"basic"`, your function, or `["basic", fn]`. Off by default. |
| `hashUserId` | `ZOROVAL_HASH_USER_ID` | Hash user IDs locally with HMAC-SHA256 (`u_<16 hex>`). Off by default (`1`, `true`, `yes`, `on` enable it). |
| `userIdSalt` | `ZOROVAL_USER_ID_SALT` | Stable salt for `hashUserId`, independent of `apiKey`. Defaults to `"zoroval:user_id:v1"`. |
| `sampleRate` | `ZOROVAL_SAMPLE_RATE` | 0 to 1; a conversation is kept or dropped as a whole. |
| `captureUngrouped` | `ZOROVAL_CAPTURE_UNGROUPED` | On by default. Set `false` (or `0`/`false`/`no`/`off`) to skip bare LLM calls outside `conversation()`, `turn()`, `trace()`, or a `conversation`/`previous_response_id` request. |
| `enabled` | `ZOROVAL_ENABLED` | `false` turns Zoroval off. |

`zoroval.status()` shows what has been sent.

## License

Apache-2.0
