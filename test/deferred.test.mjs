// Content is copied during a call and processed when the span is sent: what arrives must be what the app
// had at that moment, redacted, and the app must get its reply without waiting for any of it.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test, afterEach } from "node:test";
import * as zoroval from "../dist/node.js";
import { KEY, startGateway } from "./gateway.mjs";

afterEach(async () => { await zoroval.shutdown(1000); });

const MAIL = "priya@example.com";
const URL_CHAT = "https://api.openai.com/v1/chat/completions";
const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const call = { id: "call_1", function: { name: "pay", arguments: `{"to":"${MAIL}"}` } };
const reply = () => ({ id: "r1", model: "m-1", choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: `Mailing ${MAIL}`, tool_calls: [call] } }], usage: { prompt_tokens: 3 } });
const request = () => ({ model: "m", temperature: 0.5, tools: [{ type: "function", function: { name: "pay" } }], messages: [
  { role: "user", content: [{ type: "text", text: `I am ${MAIL} नमस्ते` }] },
  { role: "assistant", content: null, tool_calls: [call] },
  { role: "tool", tool_call_id: "call_1", content: "paid " + "y".repeat(3000) }] });

async function setup(options = {}) {
  const gateway = await startGateway();
  assert.equal(zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, ...options }), true);
  return gateway;
}
const post = (fetchFn, body, url = URL_CHAT) => fetchFn(url, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });

async function sent(gateway) {
  assert.equal(await zoroval.flush(3000), true);
  const spans = Object.fromEntries(gateway.spans().map((s) => [s.name, s.attrs]));
  await gateway.close();
  return spans;
}

test("slices, one go, a client and plain fetch all record the same call", async () => {
  const results = [];
  for (const redact of ["basic", ["basic", (value) => value]]) {
    for (const wrap of ["client", "fetch"]) {
      const gateway = await setup({ redact, maxContentBytes: 2000 });
      await zoroval.conversation("c", async () => {
        if (wrap === "fetch") await (await post(zoroval.wrapFetch(async () => json(reply())), request())).json();
        else {
          const client = zoroval.wrapOpenAI({ baseURL: "https://api.openai.com/v1", chat: { completions: { create: async () => reply() } } });
          await client.chat.completions.create(request());
        }
      });
      results.push((await sent(gateway))["chat m"]);
      await zoroval.shutdown(1000);
    }
  }
  assert.ok(!JSON.stringify(results).includes(MAIL));
  assert.equal(results[0]["zoroval.redacted"], true);
  assert.ok(results[0]["zoroval.truncated_bytes"] > 0);
  assert.equal(JSON.parse(results[0]["gen_ai.input.messages"]).length, 3);
  for (const other of results.slice(1)) assert.deepEqual(other, results[0]);
});

test("the app can change its messages and the reply after the call", async () => {
  const gateway = await setup();
  const body = request(), answer = reply(), input = { list: [1] };
  const client = zoroval.wrapOpenAI({ chat: { completions: { create: async () => answer } } });
  await zoroval.turn({ input }, async () => {
    await client.chat.completions.create(body);
    body.messages[0].content[0].text = "changed";
    body.messages.length = 1;
    answer.choices[0].message.content = "changed";
    input.list.push("changed");
  });
  const spans = await sent(gateway);
  assert.equal(JSON.parse(spans["chat m"]["gen_ai.input.messages"]).length, 3);
  assert.ok(!JSON.stringify(spans).includes("changed"));
});

test("a value that is not plain data is captured at once", async () => {
  const gateway = await setup();
  class Order { constructor(id) { this.id = id; } }
  const order = new Order(1), map = new Map([["a", 1]]);
  await zoroval.turn({ input: { order } }, async (turn) => {
    order.id = 2;
    turn.setOutput("first");
    turn.setOutput({ map }); // the last value wins, whichever way each was captured
    map.set("a", 2);
  });
  const { turn } = await sent(gateway);
  assert.equal(turn["zoroval.input"], '{"order":{"id":1}}');
  assert.equal(turn["zoroval.output"], '{"map":{"a":1}}');
});

test("wrapFetch hands over the response before its body has arrived, and flush waits for the rest", async () => {
  const gateway = await setup();
  let end;
  const body = new ReadableStream({ start(c) { end = () => { c.enqueue(new TextEncoder().encode(JSON.stringify(reply()))); c.close(); }; } });
  const traced = zoroval.wrapFetch(async () => new Response(body, { headers: { "content-type": "application/json" } }));
  const response = await post(traced, request()); // would hang if the body were awaited here
  setTimeout(end, 30);
  const spans = await sent(gateway);
  assert.equal(spans["chat m"]["gen_ai.response.id"], "r1");
  assert.equal((await response.json()).id, "r1");
});

test("a tool that runs the moment the app has a complete reply is linked to its call", async () => {
  const gateway = await setup();
  const traced = zoroval.wrapFetch(async () => json(reply()));
  for (let i = 0; i < 20; i++) {
    await zoroval.conversation(`c${i}`, () => zoroval.turn({}, async () => {
      await (await post(traced, request())).json();
      zoroval.tool("pay", {}, () => "ok"); // synchronous
    }));
  }
  assert.equal(await zoroval.flush(3000), true);
  const tools = gateway.spans().filter((s) => s.name === "execute_tool pay");
  assert.equal(tools.length, 20);
  assert.ok(tools.every((t) => t.attrs["gen_ai.tool.call.id"] === "call_1"));
  await gateway.close();
});

test("a response chain still groups its turn over plain fetch", async () => {
  const gateway = await setup();
  const traced = zoroval.wrapFetch(async () => json({ id: "r2", model: "m", status: "completed", output: [] }));
  await zoroval.turn({}, () => post(traced, { model: "m", input: "hi", previous_response_id: "r1" }, "https://api.openai.com/v1/responses"));
  const spans = await sent(gateway);
  assert.equal(spans.turn["zoroval.grouping"], "response_chain");
  assert.equal(spans["chat m"]["gen_ai.openai.previous_response_id"], "r1");
});

test("a body that is not a JSON object leaves no span", async () => {
  const gateway = await setup();
  const traced = zoroval.wrapFetch(async () => json(reply()));
  for (const body of ["hello", "{broken", "null", "12"]) await (await post(traced, body)).json();
  await zoroval.turn({}, () => {});
  assert.deepEqual(Object.keys(await sent(gateway)), ["turn"]);
});

test("the app's redact function runs in the async context of the call; if it throws, the field is dropped", async () => {
  const tenant = new AsyncLocalStorage();
  const gateway = await setup({ redact: (value) => { if (value === "bad") throw new Error("no"); return tenant.getStore(); } });
  await tenant.run("acme", () => zoroval.turn({ input: "hi" }, (turn) => turn.setOutput("bad")));
  const { turn } = await sent(gateway);
  assert.equal(turn["zoroval.input"], '"acme"');
  assert.ok(!("zoroval.output" in turn) && turn["zoroval.redacted"] === true);
});

test("the queue limit counts content that is not processed yet", async () => {
  const gateway = await setup({ maxQueueBytes: 300_000, flushIntervalMs: 60_000 });
  for (let i = 0; i < 5; i++) zoroval.turn({ name: `t${i}`, input: "x".repeat(100_000) }, () => {});
  assert.equal(zoroval.status().spansDropped, 3);
  assert.ok(zoroval.status().queueBytes <= 300_000);
  assert.deepEqual(Object.keys(await sent(gateway)), ["t3", "t4"]);
});
