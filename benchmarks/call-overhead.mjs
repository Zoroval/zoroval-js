// How much time does the SDK add to a model call?
//
// The same call with and without Zoroval, taking turns, against a fake provider and a fake ingest endpoint
// on a thread of their own. Run `npm run build` first, then: node benchmarks/call-overhead.mjs
//
// - before:   from the app's call to the provider having the request
// - response: from the provider sending the headers to the app having the Response (fetch only; the body
//             follows 10 ms after the headers)
// - result:   from the provider sending the end of the body to the app having the parsed result
// - stream:   the whole of a 500-chunk streamed reply that is all there at once
// - stall:    with 8 calls in flight, the longest time the event loop did not run
import { createServer } from "node:http";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";

const KEY = "zv_ingest_abcdefghijkl_" + "x".repeat(30);
const TEXT = "Order 48213 was delayed at the hub, so the customer asked for a refund of Rs 1,499 and wrote from " +
  "priya@example.com on 12 March. The agent checked the courier page, found no scan since Tuesday, " +
  "and offered a replacement or the money back within five days. ";
const now = () => performance.timeOrigin + performance.now();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

if (!isMainThread) {
  const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, input_tokens: 3, output_tokens: 2 };
  const chat = { id: "c1", object: "chat.completion", created: 1, model: "m", usage, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: TEXT.repeat(8) } }] };
  const claude = { id: "m1", type: "message", role: "assistant", model: "m", usage, stop_reason: "end_turn", content: [{ type: "text", text: TEXT.repeat(8) }] };
  const server = createServer((req, res) => {
    const ingest = req.url === "/v1/traces";
    req.resume().on("end", async () => {
      if (ingest) return res.writeHead(200, { "content-type": "application/json" }).end("{}");
      const got = now();
      res.writeHead(200, { "content-type": "application/json", "x-got": String(got) });
      res.flushHeaders();
      await wait(10);
      const body = req.url.includes("messages") ? claude : chat;
      res.end(JSON.stringify({ ...body, ended: now() }));
    });
  });
  server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
} else {
  const zoroval = await import(process.env.ZOROVAL_DIST ?? "../dist/node.js");
  const worker = new Worker(new URL(import.meta.url));
  const port = await new Promise((r) => worker.once("message", r));
  const url = `http://127.0.0.1:${port}/v1`;
  const messages = (size) => Array.from({ length: Math.max(1, size / 2000) }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${i} ${TEXT.repeat(9).slice(0, 2000)}` }));
  const quantile = (list, q) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * q))];

  /** One call: [before, response, result] in ms. */
  const viaFetch = (doFetch) => async (msgs) => {
    const body = JSON.stringify({ model: "m", messages: msgs });
    const start = now();
    const response = await doFetch(`${url}/chat/completions`, { method: "POST", body, headers: { "content-type": "application/json" } });
    const has = now(), got = Number(response.headers.get("x-got"));
    const reply = await response.json();
    return [got - start, has - got, now() - reply.ended];
  };
  const viaClient = (create) => async (msgs) => {
    let got = 0;
    const start = now();
    const reply = await create({ model: "m", max_tokens: 10, messages: msgs }, (response) => (got = Number(response.headers.get("x-got"))));
    return [got - start, 0, now() - reply.ended];
  };
  const spying = (seen) => async (input, init) => {
    const response = await fetch(input, init);
    seen.last = response;
    return response;
  };
  const openai = (wrap) => {
    const seen = {}, client = wrap(new OpenAI({ apiKey: "sk-test", baseURL: url, fetch: spying(seen) }));
    return viaClient(async (body, on) => { const reply = await client.chat.completions.create(body); on(seen.last); return reply; });
  };
  const anthropic = (wrap) => {
    const seen = {}, client = wrap(new Anthropic({ apiKey: "sk-test", baseURL: url.replace("/v1", ""), fetch: spying(seen) }));
    return viaClient(async (body, on) => { const reply = await client.messages.create(body); on(seen.last); return reply; });
  };
  const APIS = {
    wrapFetch: () => [viaFetch(zoroval.wrapFetch(fetch, { baseURLs: [url] })), viaFetch(fetch)],
    wrapOpenAI: () => [openai(zoroval.wrapOpenAI), openai((c) => c)],
    wrapAnthropic: () => [anthropic(zoroval.wrapAnthropic), anthropic((c) => c)],
  };

  const chunk = { id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "word " }, finish_reason: null }] };
  const events = `data: ${JSON.stringify(chunk)}\n\n`.repeat(500) + "data: [DONE]\n\n";
  const streamed = async () => new Response(events, { headers: { "content-type": "text/event-stream" } });
  const body = { model: "m", stream: true, messages: messages(10_000) };
  const STREAMS = {
    wrapFetch: () => {
      const run = (doFetch) => async () => (await doFetch(`${url}/chat/completions`, { method: "POST", body: JSON.stringify(body) })).text();
      return { traced: run(zoroval.wrapFetch(streamed, { baseURLs: [url] })), alone: run(streamed) };
    },
    wrapOpenAI: () => {
      const run = (wrap) => {
        const client = wrap(new OpenAI({ apiKey: "sk-test", baseURL: url, fetch: streamed }));
        return async () => { for await (const event of await client.chat.completions.create(body)) void event; };
      };
      return { traced: run(zoroval.wrapOpenAI), alone: run((c) => c) };
    },
  };

  for (const redact of [undefined, "basic"]) {
    zoroval.init({ apiKey: KEY, ingestUrl: `http://127.0.0.1:${port}`, ...(redact ? { redact } : {}) });
    console.log(`redact ${redact ?? "off"}: median ms added (p99 traced, p99 alone)`);
    for (const [name, make] of Object.entries(APIS)) {
      const [traced, alone] = make();
      for (const [label, size] of [["10 KB", 10_000], ["100 KB", 100_000], ["1 MB", 1_000_000]]) {
        const msgs = messages(size);
        const times = { traced: [[], [], []], alone: [[], [], []] };
        for (let i = 0; i < 45; i++) {
          for (const [who, call] of [["traced", traced], ["alone", alone]]) {
            const took = await call(msgs);
            if (i >= 5) took.forEach((ms, at) => times[who][at].push(ms));
          }
        }
        const cells = ["before", "response", "result"].flatMap((part, at) => {
          if (part === "response" && name !== "wrapFetch") return [];
          const [a, b] = [times.traced[at], times.alone[at]];
          return `${part} ${(quantile(a, 0.5) - quantile(b, 0.5)).toFixed(2).padStart(6)} (${quantile(a, 0.99).toFixed(1)}, ${quantile(b, 0.99).toFixed(1)})`;
        });
        console.log(`  ${name.padEnd(13)} ${label.padStart(6)}  ${cells.join("   ")}`);
      }
      if (STREAMS[name]) {
        const took = { traced: [], alone: [] };
        const calls = STREAMS[name]();
        for (let i = 0; i < 45; i++) for (const who of ["traced", "alone"]) {
          const start = now();
          await calls[who]();
          if (i >= 5) took[who].push(now() - start);
          await wait(2);
        }
        console.log(`  ${name.padEnd(13)} stream  ${(quantile(took.traced, 0.5) - quantile(took.alone, 0.5)).toFixed(2).padStart(6)} (${quantile(took.traced, 0.99).toFixed(1)}, ${quantile(took.alone, 0.99).toFixed(1)})`);
      }
      const msgs = messages(1_000_000);
      const stall = async (call) => {
        let last = now(), worst = 0;
        const timer = setInterval(() => { worst = Math.max(worst, now() - last); last = now(); }, 1);
        await Promise.all(Array.from({ length: 8 }, async (_, i) => { await wait(i * 5); for (let n = 0; n < 5; n++) await call(msgs); }));
        await zoroval.flush(10_000);
        clearInterval(timer);
        return worst.toFixed(0);
      };
      console.log(`  ${name.padEnd(13)}   1 MB  stall traced ${await stall(traced)}, alone ${await stall(alone)}`);
    }
    const status = await zoroval.shutdown(10_000);
    // Content that was not processed would make the numbers look better than they are.
    console.log(`  spans sent ${status.spansExported}, dropped ${status.spansDropped}, failed ${status.spansFailed}, errors ${status.internalErrors + status.redactErrors}`);
  }
  await worker.terminate();
}
