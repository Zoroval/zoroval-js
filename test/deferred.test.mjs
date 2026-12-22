// Content is copied during a call and processed when the span is sent: what arrives must be what the app
// had at that moment, redacted, and the app must get its reply without waiting for any of it.
import assert from "node:assert/strict";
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
      const span = (await sent(gateway))["chat m"];
      delete span["zoroval.sdk.overhead_us"];
      results.push(span);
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

test("the app's redact function runs during the call; if it throws, the field is dropped", async () => {
  let hide = true; // state of the request: run later, the function would let the text through
  const gateway = await setup({ redact: (value) => { if (value === "bad") throw new Error("no"); return hide ? "[HIDDEN]" : value; } });
  await zoroval.turn({ input: "hi" }, async (turn) => {
    turn.setOutput("bad");
    await (await post(zoroval.wrapFetch(async () => json({ id: "r1", choices: [] })), request())).json();
  });
  hide = false;
  const spans = await sent(gateway);
  assert.equal(spans.turn["zoroval.input"], '"[HIDDEN]"');
  assert.equal(spans["chat m"]["gen_ai.input.messages"], '"[HIDDEN]"');
  assert.ok(!("zoroval.output" in spans.turn) && spans.turn["zoroval.redacted"] === true);
});

test("overhead_us is our time inside the call only, and counts work that is done there", async () => {
  const busy = (ms) => { for (const end = performance.now() + ms; performance.now() < end;); };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const events = `data: ${JSON.stringify({ choices: [{ delta: { content: "a" } }] })}\n\n`.repeat(3);
  const measure = async (options) => {
    const gateway = await setup(options);
    const answer = { client: async () => { await wait(50); return { ...reply(), model: "client" }; }, stream: async function* () { for (let i = 0; i < 3; i++) { await wait(20); yield { choices: [] }; } } };
    const client = zoroval.wrapOpenAI({ chat: { completions: { create: async (body) => (body.stream ? answer.stream() : answer.client()) } } });
    await client.chat.completions.create({ ...request(), model: "client" });
    for await (const event of await client.chat.completions.create({ ...request(), model: "stream", stream: true })) { void event; busy(20); }
    await (await post(zoroval.wrapFetch(async () => { await wait(50); return json(reply()); }), { ...request(), model: "fetch" })).json();
    await (await post(zoroval.wrapFetch(async () => { await wait(50); return new Response(events, { headers: { "content-type": "text/event-stream" } }); }), { ...request(), model: "sse" })).text();
    const spans = await sent(gateway);
    await zoroval.shutdown(1000);
    return ["client", "stream", "fetch", "sse"].map((name) => spans[`chat ${name}`]["zoroval.sdk.overhead_us"]);
  };
  for (const value of await measure({})) assert.ok(Number.isInteger(value) && value > 0 && value < 20_000, String(value));
  // Two input fields for every call; the output and its tool call too for the first.
  const [client, ...rest] = await measure({ redact: (value) => { busy(15); return value; } });
  assert.ok(client >= 60_000, String(client));
  for (const value of rest) assert.ok(value >= 30_000, String(value));
});

test("the queue limit counts content that is not processed yet", async () => {
  const gateway = await setup({ maxQueueBytes: 300_000, flushIntervalMs: 60_000 });
  for (let i = 0; i < 5; i++) zoroval.turn({ name: `t${i}`, input: "x".repeat(100_000) }, () => {});
  assert.equal(zoroval.status().spansDropped, 3);
  assert.ok(zoroval.status().queueBytes <= 300_000);
  assert.deepEqual(Object.keys(await sent(gateway)), ["t3", "t4"]);
});

const pay = (id, args) => json({ id: "r", model: "m", choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id, function: { name: "pay", arguments: JSON.stringify(args) } }] } }] });
const drain = async (response) => { const reader = response.body.getReader(); while (!(await reader.read()).done); };
const toolIds = (gateway) => gateway.spans().filter((s) => s.name === "execute_tool pay").map((s) => s.attrs["gen_ai.tool.call.id"]);

test("a tool is never linked to an older unclaimed call of the same name", async () => {
  const gateway = await setup();
  let n = 0;
  const traced = zoroval.wrapFetch(async () => pay(`call_${++n}`, { n }));
  for (let i = 0; i < 10; i++) {
    await zoroval.conversation(`c${i}`, async () => {
      await zoroval.turn({}, async () => drain(await post(traced, request()))); // the app refuses this call
      await zoroval.turn({}, async () => {
        await drain(await post(traced, request()));
        zoroval.tool("pay", { arguments: { n } }, () => "ok"); // before our copy of the reply is read
      });
    });
  }
  assert.equal(await zoroval.flush(3000), true);
  assert.deepEqual(toolIds(gateway), Array.from({ length: 10 }, (_, i) => `call_${2 * i + 2}`));
  await gateway.close();
});

test("a slow reply of an earlier turn does not hold up a tool of this turn", async () => {
  const gateway = await setup({ flushIntervalMs: 20 });
  let end;
  const slow = () => new Response(new ReadableStream({ start(c) { end = () => c.close(); } }), { headers: { "content-type": "text/event-stream" } });
  let first = true;
  const traced = zoroval.wrapFetch(async () => (first ? ((first = false), slow()) : pay("call_2", { n: 2 })));
  await zoroval.conversation("c", async () => {
    await zoroval.turn({}, () => post(traced, request())); // never read by the app, still open at the provider
    await zoroval.turn({}, async () => {
      await (await post(traced, request())).json();
      await new Promise((r) => setTimeout(r, 5));
      zoroval.tool("pay", { arguments: { n: 2 } }, () => "ok");
    });
  });
  for (let i = 0; i < 40 && !toolIds(gateway).length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(toolIds(gateway), ["call_2"], "sent with its id while the first reply is still open");
  end();
  await zoroval.flush(3000);
  await gateway.close();
});

test("inline media is left out of the copy, and what is recorded about it stays the same", async () => {
  const data = "A".repeat(3_000_000);
  const content = [
    { type: "text", text: 'see {"url": "data:image/png;base64,' + "B".repeat(400) + '"}' },
    { type: "image_url", image_url: { url: `data:image/png;base64,${data}` } },
    { type: "input_audio", input_audio: { data, format: "wav" } },
    { type: "file", file: { file_data: `data:application/pdf;base64,${data}` } },
  ];
  const messages = [{ role: "user", content }, { role: "assistant", content: "ok" }];
  const claude = [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }, { type: "text", text: "hi" }] }];
  const gateway = await setup({ maxQueueBytes: 100_000, flushIntervalMs: 60_000 });
  await zoroval.wrapOpenAI({ chat: { completions: { create: async () => reply() } } }).chat.completions.create({ model: "client", messages });
  await post(zoroval.wrapFetch(async () => json(reply())), { model: "fetch", messages });
  await zoroval.wrapAnthropic({ messages: { create: async () => ({ content: [] }) } }).messages.create({ model: "claude", messages: claude });
  const spans = await sent(gateway);
  assert.equal(zoroval.status().spansDropped, 0);
  assert.equal(spans["chat client"]["gen_ai.input.messages"], spans["chat fetch"]["gen_ai.input.messages"]);
  const [user, answer] = JSON.parse(spans["chat fetch"]["gen_ai.input.messages"]);
  assert.equal(user.parts[0].content, content[0].text, "text that only looks like media is kept");
  assert.deepEqual(user.parts.slice(1), [{ type: "image", content: "[image omitted]" }, { type: "audio", content: "[audio omitted]" }, { type: "file", content: "[file omitted]" }]);
  assert.equal(answer.parts[0].content, "ok");
  assert.deepEqual(JSON.parse(spans["chat claude"]["gen_ai.input.messages"])[0].parts[0], { type: "image", content: "[image omitted]" });
});

test("tool input and tool results are not taken for media", async () => {
  const rows = "name,total\n" + "ana,12\n".repeat(60), b64 = "QUJD".repeat(200);
  const inputs = [{ format: "csv", data: rows }, { file_data: rows }, { type: "base64", data: b64 }, { input_audio: { data: b64, format: "wav" } },
    { file: { file_data: b64 } }, { url: `data:text/csv;base64,${b64}` }];
  const image = { role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } }, { type: "input_audio", input_audio: { format: "wav", data: b64 } }] };
  const chat = (args) => [image,
    { role: "assistant", tool_calls: inputs.map((value, i) => ({ id: `c${i}`, type: "function", function: { name: "save", arguments: args(value) } })) },
    { role: "tool", tool_call_id: "c0", content: JSON.stringify(inputs[0]) }];
  const claude = [
    { role: "assistant", content: inputs.map((input, i) => ({ type: "tool_use", id: `t${i}`, name: "save", input })) },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t0", content: rows }, { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: rows }] }] }];
  const input = [
    { type: "function_call", call_id: "f", name: "save", arguments: JSON.stringify(inputs[0]) },
    { type: "function_call_output", call_id: "f", output: JSON.stringify(inputs[0]) }];
  const results = [];
  for (const redact of [undefined, (value) => value]) { // copied now and processed later, and processed at once
    const gateway = await setup({ redact });
    const client = zoroval.wrapOpenAI({ chat: { completions: { create: async () => reply() } }, responses: { create: async () => ({ output: [] }) } });
    for (const [name, args] of [["text", JSON.stringify], ["object", (value) => value]]) {
      await client.chat.completions.create({ model: `client ${name}`, messages: chat(args) });
      await (await post(zoroval.wrapFetch(async () => json(reply())), { model: `fetch ${name}`, messages: chat(args) })).json();
    }
    await client.responses.create({ model: "responses", input });
    await zoroval.wrapAnthropic({ messages: { create: async () => ({ content: [] }) } }).messages.create({ model: "claude", messages: claude });
    results.push(Object.fromEntries(Object.entries(await sent(gateway)).map(([name, attrs]) => [name, attrs["gen_ai.input.messages"]])));
    await zoroval.shutdown(1000);
  }
  assert.deepEqual(results[0], results[1]);
  const count = (text) => [text.split("ana,12").length - 1, text.split(b64).length - 1];
  assert.deepEqual(count(results[0]["chat claude"]), [240, 4]);
  assert.deepEqual(count(results[0]["chat responses"]), [120, 0]);
  for (const name of ["client text", "client object", "fetch text", "fetch object"]) assert.deepEqual(count(results[0][`chat ${name}`]), [180, 4], name);
});

test("a large object that holds itself is copied once, not a hundred times", async () => {
  const gateway = await setup();
  const input = { items: Array.from({ length: 20_000 }, (_, id) => ({ id })) };
  input.self = input;
  const start = performance.now();
  zoroval.turn({ input }, () => {});
  assert.ok(performance.now() - start < 500);
  assert.match((await sent(gateway)).turn["zoroval.input"], /"self":"\[Circular\]"/);
});

for (const [name, redact] of [["basic", "basic"], ["a function", (v) => JSON.parse(JSON.stringify(v).replaceAll(MAIL, "[EMAIL]"))]]) {
  test(`redact ${name} covers error messages, stop sequences and metadata`, async () => {
    const gateway = await setup({ redact });
    const failed = { id: "r", model: "m", status: "failed", error: { code: "x", message: `bad ${MAIL}` }, output: [] };
    const client = zoroval.wrapOpenAI({ responses: { create: async () => failed }, chat: { completions: { create: async () => { throw new Error(`no ${MAIL}`); } } } });
    await zoroval.turn({ metadata: { mail: MAIL } }, async (turn) => {
      await client.responses.create({ model: "failed", input: "x" });
      await client.chat.completions.create({ model: "threw", messages: [], stop: [MAIL] }).catch(() => {});
      await post(zoroval.wrapFetch(async () => new Response(JSON.stringify({ error: { message: MAIL } }), { status: 400 })), { model: "http", messages: [], stop: MAIL });
      turn.setError(`failed for ${MAIL}`);
    });
    assert.equal(await zoroval.flush(3000), true);
    const spans = gateway.spans();
    assert.equal(spans.length, 4);
    assert.ok(!JSON.stringify(spans).includes(MAIL));
    assert.equal(spans.filter((s) => s.status?.message.includes("[EMAIL]")).length, 4);
    assert.deepEqual(spans.find((s) => s.name === "chat http").attrs["gen_ai.request.stop_sequences"], ["[EMAIL]"]);
    await gateway.close();
  });
}
