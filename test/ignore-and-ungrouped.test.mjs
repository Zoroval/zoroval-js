import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { afterEach, test } from "node:test";
import * as zoroval from "../dist/node.js";
import { OpenAI } from "./openai-packages.mjs";
import { KEY, startGateway } from "./gateway.mjs";
import { startFakeOpenAI } from "./fake-openai.mjs";
import { startFakeAnthropic } from "./fake-anthropic.mjs";

let Anthropic = null;
let anthropicLoadError = null;
try {
  Anthropic = (await import("@anthropic-ai/sdk")).default;
} catch (error) {
  anthropicLoadError = error;
}
const anthropicTest = (name, fn) =>
  test(name, { skip: Anthropic ? false : `@anthropic-ai/sdk does not load on Node ${process.versions.node}: ${anthropicLoadError?.message}` }, fn);

const fast = { flushIntervalMs: 20 };
const savedEnv = process.env.ZOROVAL_CAPTURE_UNGROUPED;

afterEach(async () => {
  if (savedEnv === undefined) delete process.env.ZOROVAL_CAPTURE_UNGROUPED;
  else process.env.ZOROVAL_CAPTURE_UNGROUPED = savedEnv;
  await zoroval.shutdown(1000);
});

const gens = (gateway) => gateway.spans().filter((s) => s.attrs["zoroval.observation.type"] === "generation");
const traces = (gateway) => gateway.spans().filter((s) => s.attrs["zoroval.observation.type"] === "trace");
const turns = (gateway) => gateway.spans().filter((s) => s.attrs["zoroval.observation.type"] === "turn");

test("ignore() suppresses spans and LLM calls outside and inside conversation()", async () => {
  const fake = await startFakeOpenAI();
  const gateway = await startGateway();
  zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, ...fast });
  const openai = zoroval.wrapOpenAI(new OpenAI({ apiKey: "sk-test", baseURL: fake.url, maxRetries: 0 }));

  const outsideVal = await zoroval.ignore(async () => {
    await zoroval.turn({ input: "hidden turn" }, async (t) => {
      t.setOutput("hidden");
      await zoroval.step("hidden step", async () => {});
      await zoroval.tool("hidden_tool", async () => {});
    });
    await zoroval.trace("hidden-trace", async () => {});
    await openai.chat.completions.create({
      model: "gpt-test",
      messages: [{ role: "user", content: "outside ignored" }],
    });
    return "ok-outside";
  });
  assert.equal(outsideVal, "ok-outside");

  const boom = new Error("ignored boom");
  await assert.rejects(
    () => zoroval.ignore(async () => { throw boom; }),
    (err) => err === boom,
  );

  await zoroval.conversation("chat-1", { userId: "u1" }, () =>
    zoroval.turn({ input: "visible" }, async (t) => {
      const insideVal = await zoroval.ignore(async () => {
        zoroval.setUser("should-not-overwrite");
        zoroval.setTags("should-not-add");
        zoroval.setMetadata({ ignored: true });
        zoroval.currentObservation().setOutput("should-not-set");
        await zoroval.conversation("nested-ignored", () =>
          zoroval.turn({ input: "nested" }, async () => {}),
        );
        await zoroval.step("ignored-step", async () => {});
        await zoroval.tool("ignored_tool", async () => {});
        await openai.chat.completions.create({
          model: "gpt-test",
          messages: [{ role: "user", content: "inside ignored" }],
        });
        return "ok-inside";
      });
      assert.equal(insideVal, "ok-inside");
      await openai.chat.completions.create({
        model: "gpt-test",
        messages: [{ role: "user", content: "visible call" }],
      });
      t.setOutput("visible reply");
    }),
  );

  // Ignored Responses API call with previous_response_id inside an ungrouped turn must not mark it response_chain.
  await zoroval.turn({ input: "ungrouped-turn" }, async () => {
    await zoroval.ignore(() =>
      openai.responses.create({
        model: "gpt-test",
        previous_response_id: "resp_ignored",
        input: "side call",
      }),
    );
  });

  await zoroval.flush(3000);

  assert.equal(zoroval.status().skippedUngrouped, 0);
  const allSpans = gateway.spans();
  assert.equal(allSpans.length, 3, `expected turn + gen + ungrouped turn, got ${allSpans.map((s) => s.name).join(", ")}`);
  const chatTurn = turns(gateway).find((s) => s.attrs["zoroval.conversation.id"] === "chat-1");
  assert.ok(chatTurn);
  assert.equal(chatTurn.attrs["zoroval.user.id"], "u1");
  assert.equal(chatTurn.attrs["zoroval.tags"], undefined);
  assert.equal(chatTurn.attrs["zoroval.metadata"], undefined);
  assert.equal(chatTurn.attrs["zoroval.output"], '"visible reply"');

  const ungroupedTurn = turns(gateway).find((s) => s.attrs["zoroval.input"] === '"ungrouped-turn"');
  assert.equal(ungroupedTurn.attrs["zoroval.grouping"], "ungrouped");

  assert.equal(gens(gateway).length, 1);
  assert.match(gens(gateway)[0].attrs["gen_ai.input.messages"], /visible call/);

  await gateway.close();
  await fake.close();
});

test("ignore() returns fn() normally when AsyncLocalStorage is unavailable", () => {
  const indexPath = new URL("../dist/index.js", import.meta.url).href;
  const out = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import * as zoroval from ${JSON.stringify(indexPath)};
       const value = zoroval.ignore(() => 40 + 2);
       console.log(JSON.stringify({ value, hasAls: typeof globalThis.AsyncLocalStorage }));`,
    ],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(out);
  assert.equal(parsed.hasAls, "undefined");
  assert.equal(parsed.value, 42);
});

test("captureUngrouped defaults to true and records bare calls", async () => {
  const fake = await startFakeOpenAI();
  const gateway = await startGateway();
  delete process.env.ZOROVAL_CAPTURE_UNGROUPED;
  zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, ...fast });
  const openai = zoroval.wrapOpenAI(new OpenAI({ apiKey: "sk-test", baseURL: fake.url, maxRetries: 0 }));

  await openai.chat.completions.create({
    model: "gpt-test",
    messages: [{ role: "user", content: "bare default" }],
  });
  await zoroval.flush(3000);

  assert.equal(gens(gateway).length, 1);
  assert.equal(zoroval.status().skippedUngrouped, 0);

  await gateway.close();
  await fake.close();
});

test("captureUngrouped: false skips bare calls with one-time warning and keeps all scoped calls", async () => {
  const fake = await startFakeOpenAI();
  const gateway = await startGateway();
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, captureUngrouped: false, ...fast });
    const openai = zoroval.wrapOpenAI(new OpenAI({ apiKey: "sk-test", baseURL: fake.url, maxRetries: 0 }));
    const tracedFetch = zoroval.wrapFetch(globalThis.fetch, { baseURLs: [fake.url] });
    const fetchPost = (path, body) =>
      tracedFetch(`${fake.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sk-test" },
        body: JSON.stringify(body),
      }).then((r) => r.json());

    // Bare calls: must be skipped and counted.
    await openai.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "bare-openai-1" }] });
    await openai.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "bare-openai-2" }] });
    await fetchPost("/chat/completions", { model: "gpt-test", messages: [{ role: "user", content: "bare-fetch" }] });
    assert.equal(zoroval.status().skippedUngrouped, 3);
    const skipWarnings = warnings.filter((w) => w.includes("captureUngrouped is false"));
    assert.equal(skipWarnings.length, 1, `expected one-time warning, got ${skipWarnings.length}`);

    // Scoped calls: must ALL be preserved.
    await zoroval.conversation("conv-scope", () =>
      openai.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "in-conversation" }] }),
    );
    await zoroval.turn({ input: "t" }, () =>
      openai.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "in-turn" }] }),
    );
    await zoroval.trace("bg-job", () =>
      openai.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "in-trace" }] }),
    );
    await zoroval.step("s", () =>
      openai.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "in-step" }] }),
    );
    await zoroval.tool("my_tool", () =>
      openai.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "in-tool" }] }),
    );
    await openai.responses.create({ model: "gpt-test", conversation: "conv-str", input: "resp-conv-str" });
    await openai.responses.create({ model: "gpt-test", conversation: { id: "conv-obj" }, input: "resp-conv-obj" });
    await openai.responses.create({ model: "gpt-test", previous_response_id: "resp_prev", input: "resp-chain" });
    await fetchPost("/responses", { model: "gpt-test", conversation: "conv-fetch", input: "fetch-conv" });
    await fetchPost("/responses", { model: "gpt-test", previous_response_id: "resp_fetch", input: "fetch-chain" });

    await zoroval.flush(3000);

    assert.equal(zoroval.status().skippedUngrouped, 3);
    assert.equal(traces(gateway).length, 1);
    assert.equal(traces(gateway)[0].attrs["zoroval.grouping"], "not_chat");

    const allInput = gens(gateway).map((s) => s.attrs["gen_ai.input.messages"] ?? "").join("\n");
    for (const expected of [
      "in-conversation",
      "in-turn",
      "in-trace",
      "in-step",
      "in-tool",
      "resp-conv-str",
      "resp-conv-obj",
      "resp-chain",
      "fetch-conv",
      "fetch-chain",
    ]) {
      assert.ok(allInput.includes(expected), `missing scoped call ${expected}`);
    }
    for (const skipped of ["bare-openai-1", "bare-openai-2", "bare-fetch"]) {
      assert.ok(!allInput.includes(skipped), `unexpected bare call ${skipped}`);
    }
    assert.equal(gens(gateway).length, 10);
  } finally {
    console.warn = origWarn;
    await gateway.close();
    await fake.close();
  }
});

anthropicTest("captureUngrouped: false skips bare Anthropic call and keeps trace()/conversation() call", async () => {
  const fake = await startFakeAnthropic();
  const gateway = await startGateway();
  zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, captureUngrouped: false, ...fast });
  const anthropic = zoroval.wrapAnthropic(new Anthropic({ apiKey: "sk-ant-test", baseURL: fake.url, maxRetries: 0 }));

  await anthropic.messages.create({
    model: "claude-test",
    max_tokens: 50,
    messages: [{ role: "user", content: "bare-ant" }],
  });
  await zoroval.trace("ant-job", () =>
    anthropic.messages.create({
      model: "claude-test",
      max_tokens: 50,
      messages: [{ role: "user", content: "traced-ant" }],
    }),
  );
  await zoroval.flush(3000);

  assert.equal(zoroval.status().skippedUngrouped, 1);
  assert.equal(gens(gateway).length, 1);
  assert.match(gens(gateway)[0].attrs["gen_ai.input.messages"], /traced-ant/);

  await gateway.close();
  await fake.close();
});

test("ZOROVAL_CAPTURE_UNGROUPED env var falsy values disable bare calls and explicit option wins", async () => {
  const fake = await startFakeOpenAI();
  for (const falsy of ["0", "false", "FALSE", " no ", "Off"]) {
    const gateway = await startGateway();
    process.env.ZOROVAL_CAPTURE_UNGROUPED = falsy;
    zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, ...fast });
    const openai = zoroval.wrapOpenAI(new OpenAI({ apiKey: "sk-test", baseURL: fake.url, maxRetries: 0 }));
    await openai.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "skip" }] });
    await zoroval.flush(3000);
    assert.equal(gens(gateway).length, 0, `falsy=${falsy}`);
    assert.equal(zoroval.status().skippedUngrouped, 1, `falsy=${falsy}`);
    await zoroval.shutdown(1000);
    await gateway.close();
  }

  for (const truthy of ["", "1", "true", "yes", "on"]) {
    const gateway = await startGateway();
    process.env.ZOROVAL_CAPTURE_UNGROUPED = truthy;
    zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, ...fast });
    const openai = zoroval.wrapOpenAI(new OpenAI({ apiKey: "sk-test", baseURL: fake.url, maxRetries: 0 }));
    await openai.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "keep" }] });
    await zoroval.flush(3000);
    assert.equal(gens(gateway).length, 1, `truthy=${truthy}`);
    assert.equal(zoroval.status().skippedUngrouped, 0, `truthy=${truthy}`);
    await zoroval.shutdown(1000);
    await gateway.close();
  }

  const gateway = await startGateway();
  process.env.ZOROVAL_CAPTURE_UNGROUPED = "false";
  zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, captureUngrouped: true, ...fast });
  const openai = zoroval.wrapOpenAI(new OpenAI({ apiKey: "sk-test", baseURL: fake.url, maxRetries: 0 }));
  await openai.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "override" }] });
  await zoroval.flush(3000);
  assert.equal(gens(gateway).length, 1);
  assert.equal(zoroval.status().skippedUngrouped, 0);
  await gateway.close();
  await fake.close();
});

test("withZoroval reads ZOROVAL_CAPTURE_UNGROUPED from Worker env bindings", async () => {
  const fake = await startFakeOpenAI();
  const gateway = await startGateway();
  const openai = zoroval.wrapOpenAI(new OpenAI({ apiKey: "sk-test", baseURL: fake.url, maxRetries: 0 }));
  const pending = [];
  const worker = zoroval.withZoroval({
    async fetch() {
      await openai.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "worker-bare" }] });
      await zoroval.trace("worker-trace", () =>
        openai.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "worker-traced" }] }),
      );
      return new Response("ok");
    },
  });
  await worker.fetch(
    new Request("https://example.test/"),
    { ZOROVAL_INGEST_KEY: KEY, ZOROVAL_INGEST_URL: gateway.url, ZOROVAL_CAPTURE_UNGROUPED: "false" },
    { waitUntil: (p) => pending.push(p) },
  );
  await Promise.all(pending);

  assert.equal(zoroval.status().skippedUngrouped, 1);
  assert.equal(gens(gateway).length, 1);
  assert.match(gens(gateway)[0].attrs["gen_ai.input.messages"], /worker-traced/);

  await gateway.close();
  await fake.close();
});
