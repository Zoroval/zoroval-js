import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import * as zoroval from "../dist/node.js";
import { OpenAI } from "./openai-packages.mjs";
import { KEY, startGateway } from "./gateway.mjs";
import { startFakeOpenAI } from "./fake-openai.mjs";

const fast = { flushIntervalMs: 20 };

afterEach(async () => {
  await zoroval.shutdown(1000);
});

const rawAttr = (request, spanName, key) => {
  for (const rs of request.raw.resourceSpans ?? []) {
    for (const ss of rs.scopeSpans ?? []) {
      for (const s of ss.spans ?? []) {
        if (s.name === spanName) return s.attributes.find((a) => a.key === key);
      }
    }
  }
  return undefined;
};

test('conversation() normalizes "automated", "scheduled", and "test" (case-insensitive) to zoroval.run.kind = "automated" without zoroval.test', async () => {
  const gateway = await startGateway();
  zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, ...fast });

  for (const kind of ["automated", "AUTOMATED", "scheduled", "Scheduled", "test", " Test "]) {
    await zoroval.conversation(`conv-${kind.trim()}`, { kind }, () =>
      zoroval.turn({ name: `turn-${kind.trim()}`, input: "ping" }, async (t) => {
        t.setOutput("pong");
      }),
    );
  }
  await zoroval.flush(3000);

  const turns = gateway.spans().filter((s) => s.attrs["zoroval.observation.type"] === "turn");
  assert.equal(turns.length, 6);
  for (const turn of turns) {
    assert.strictEqual(turn.attrs["zoroval.run.kind"], "automated", turn.name);
    assert.equal("zoroval.test" in turn.attrs, false, turn.name);
    const otlpAttr = gateway.requests.map((r) => rawAttr(r, turn.name, "zoroval.run.kind")).find(Boolean);
    assert.deepEqual(otlpAttr?.value, { stringValue: "automated" }, turn.name);
  }

  await gateway.close();
});

test('turn() and trace() accept kind and never set zoroval.test', async () => {
  const gateway = await startGateway();
  zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, ...fast });

  await zoroval.turn({ name: "turn-auto", kind: "scheduled", input: "a" }, async () => {});
  await zoroval.trace({ name: "trace-auto", kind: "TEST", input: "b" }, async () => {});
  await zoroval.flush(3000);

  const byName = Object.fromEntries(gateway.spans().map((s) => [s.name, s]));
  assert.strictEqual(byName["turn-auto"].attrs["zoroval.run.kind"], "automated");
  assert.equal("zoroval.test" in byName["turn-auto"].attrs, false);
  assert.strictEqual(byName["trace-auto"].attrs["zoroval.run.kind"], "automated");
  assert.equal("zoroval.test" in byName["trace-auto"].attrs, false);

  await gateway.close();
});

test("omitted kind emits no zoroval.run.kind and unknown kind fails open safely", async () => {
  const gateway = await startGateway();
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, ...fast });

    await zoroval.conversation("conv-default", () =>
      zoroval.turn({ name: "turn-default", input: "normal" }, async () => {}),
    );
    await zoroval.conversation("conv-unknown", { kind: "canary" }, () =>
      zoroval.turn({ name: "turn-unknown-conv", input: "x" }, async () => {}),
    );
    await zoroval.turn({ name: "turn-unknown-turn", kind: "bogus", input: "y" }, async () => {});
    await zoroval.turn({ name: "turn-nonstring-kind", kind: 123, input: "z" }, async () => {});
    await zoroval.conversation("conv-outer-auto", { kind: "automated" }, () =>
      zoroval.turn({ name: "turn-unknown-nested", kind: "typo", input: "w" }, async () => {}),
    );
    await zoroval.flush(3000);

    const byName = Object.fromEntries(gateway.spans().map((s) => [s.name, s]));
    for (const name of ["turn-default", "turn-unknown-conv", "turn-unknown-turn", "turn-nonstring-kind"]) {
      assert.equal("zoroval.run.kind" in byName[name].attrs, false, name);
      assert.equal("zoroval.test" in byName[name].attrs, false, name);
    }
    assert.strictEqual(byName["turn-unknown-nested"].attrs["zoroval.run.kind"], "automated");
    assert.equal("zoroval.test" in byName["turn-unknown-nested"].attrs, false);
    assert.equal(warnings.filter((w) => w.includes("unknown run kind")).length, 1);
  } finally {
    console.warn = origWarn;
    await gateway.close();
  }
});

test("AsyncLocalStorage propagates zoroval.run.kind across await boundaries to child spans and generations", async () => {
  const fake = await startFakeOpenAI();
  const gateway = await startGateway();
  zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, ...fast });
  const openai = zoroval.wrapOpenAI(new OpenAI({ apiKey: "sk-test", baseURL: fake.url, maxRetries: 0 }));

  const tick = () => new Promise((r) => setTimeout(r, 10));

  await zoroval.conversation("conv-async", { kind: "automated" }, async () => {
    await tick();
    await zoroval.turn({ name: "async-turn", input: "start" }, async () => {
      await tick();
      await zoroval.step("async-step", async () => {
        await tick();
        await zoroval.tool("async_tool", async () => {
          await tick();
          await openai.chat.completions.create({
            model: "gpt-test",
            messages: [{ role: "user", content: "inside automated scope" }],
          });
        });
      });
    });
  });

  await zoroval.turn({ name: "after-scope-turn", input: "normal" }, async () => {});
  await zoroval.flush(3000);

  const byName = Object.fromEntries(gateway.spans().map((s) => [s.name, s]));
  for (const name of ["async-turn", "async-step", "execute_tool async_tool"]) {
    assert.strictEqual(byName[name].attrs["zoroval.run.kind"], "automated", name);
    assert.equal("zoroval.test" in byName[name].attrs, false, name);
  }
  const gen = gateway.spans().find((s) => s.attrs["zoroval.observation.type"] === "generation");
  assert.ok(gen, "expected generation span");
  assert.strictEqual(gen.attrs["zoroval.run.kind"], "automated");
  assert.equal("zoroval.test" in gen.attrs, false);

  assert.equal("zoroval.run.kind" in byName["after-scope-turn"].attrs, false);

  await gateway.close();
  await fake.close();
});
