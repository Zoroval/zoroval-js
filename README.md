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
`setUser()`, `setTags()` and `setMetadata()` add details to the current turn.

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

For an authorized production deploy to the same Zoroval project and ingest endpoint, use the host's configured
`ZOROVAL_INGEST_KEY` if present. Otherwise, transfer the key verified by `doctor` from `.env`, `.env.local` or
`.dev.vars` through the host's secret settings without printing or committing it. For a Cloudflare Worker, use
`wrangler secret put ZOROVAL_INGEST_KEY`. On Vercel, use the project's production environment variables.

Start a new `login` and browser approval only if the user explicitly requests a separate production key or a
different Zoroval project. Use a separate git-ignored file for that key and add `--replace` only to overwrite
an existing entry in that file.

`doctor` also checks that a Cloudflare Worker has the `nodejs_als` or `nodejs_compat` flag, and
`npx zoroval doctor --wait 60` waits for your first real trace. `npx zoroval detect` lists what your project
uses (add `--json` for a machine-readable report) and `npx zoroval logout` removes what `login` wrote. None of
them prints your key or any value from your env files.

## Speed

Before a request leaves, Zoroval typically adds less than 1 ms, for prompts up to 1 MB, with built-in redaction on or off. During the call it only keeps a copy of your messages. Building the trace, redaction and sending happen after the call, and `wrapFetch` hands you the `Response` as soon as `fetch` does. A streamed reply of 500 chunks takes about 1 ms more in total.

- On Node.js that work runs on the event loop in short slices. The built-in redaction needs about 2 ms of processor time per 100 KB of text on a laptop.
- On Cloudflare Workers and Vercel Edge it runs inside `flush()`, after your response, and counts as CPU time of the request.
- Your own `redact` function runs during the call, so it can read the state of the request. Prompts are then processed during the call, and its own time is added.
- Each model call's span carries `zoroval.sdk.overhead_us`, the time the SDK took inside that call. On Workers and Edge, where the clock stands still while code runs, it is usually 0.
- If traces arrive faster than they can be sent, the oldest are dropped and counted in `zoroval.status()`. Your calls do not wait.

## Privacy

Prompts, outputs and tool calls are sent as they are unless you turn on redaction.

**Built-in redaction** is off by default. Turn it on with:

```ts
zoroval.init({ redact: "basic" });
```

Before anything leaves your app, it replaces these values with a label:

| Value | Label |
| --- | --- |
| Payment card numbers: 13 to 19 digits that start like a card and pass the card check digit | `[CARD]` |
| Email addresses | `[EMAIL]` |
| Phone numbers written with + and a country code, such as +91 98765 43210. Indian mobile numbers without + only when a phone word comes right before them (phone, mobile, mob, cell, contact, WhatsApp, call, ph, tel, "my number is") or they sit under a key such as phone, mobile, phone_number, contact or whatsapp | `[PHONE]` |
| Aadhaar numbers: 12 digits that pass the Aadhaar check digit | `[AADHAAR]` |
| PAN numbers | `[PAN]` |
| API keys and tokens with a known prefix (OpenAI, Anthropic, Stripe, Razorpay, GitHub, GitLab, AWS, Slack, Google, Hugging Face, npm, SendGrid, Zoroval), JWTs, bearer tokens and private keys | `[SECRET]` |

It finds these with or without spaces, dashes or line breaks, and in full-width or Indian-script digits. A 10-digit number on its own, or with only 0 or 91 in front, is kept: `8123456789` and `{ id: "9876543210" }` stay as they are, `call me on 98765 43210` and `{ phone: "9876543210" }` do not. A 12-digit number that could be Aadhaar is kept when a word such as order, PNR, invoice, AWB or tracking comes right before it or is its key, as in `{ orderId: "234567890124" }`. Numbers stored as numbers are left alone unless the key names a phone, mobile, card or Aadhaar field, as in `{ phone: 9876543210 }`.

It does not find names, addresses, health details, bank account or UPI IDs, landline numbers without +, or anything not in the table. It matches patterns, so it can miss a value written an unusual way, and it can replace an ID that happens to look like a card or Aadhaar number.

**Your own function:** `zoroval.init({ redact: fn })` passes each prompt, output and tool call through `fn`. To use both, `zoroval.init({ redact: ["basic", fn] })`: the built-in runs first and `fn` gets its output. If `fn` throws or returns `null`, that field is dropped, never sent raw.

- Redaction, built-in or your own function, also covers metadata, error messages and stop sequences. Your function gets a string for each error message and stop sequence. User ids, conversation ids, tags and span names are sent as you set them.
- Redaction runs in your process. See [Speed](#speed).

## Options

| Option | Environment variable | |
| --- | --- | --- |
| `apiKey` | `ZOROVAL_INGEST_KEY` | Your ingest key. |
| `serviceName` | `ZOROVAL_SERVICE_NAME` | Name of your service. |
| `environment` | `ZOROVAL_ENVIRONMENT` | For example `production`. |
| `release` | `ZOROVAL_RELEASE` | Your app version. |
| `redact` | | `"basic"`, your function, or `["basic", fn]`. Off by default. |
| `sampleRate` | `ZOROVAL_SAMPLE_RATE` | 0 to 1; a conversation is kept or dropped as a whole. |
| `enabled` | `ZOROVAL_ENABLED` | `false` turns Zoroval off. |

`zoroval.status()` shows what has been sent.

## License

Apache-2.0
