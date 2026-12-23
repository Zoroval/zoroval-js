import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test, afterEach } from "node:test";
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
const OTHER_KEY = "zv_ingest_bbbbbbbbbbbb_0123456789abcdef01234567";
const savedEnv = {
  hash: process.env.ZOROVAL_HASH_USER_ID,
  salt: process.env.ZOROVAL_USER_ID_SALT,
};

function restoreEnv() {
  if (savedEnv.hash === undefined) delete process.env.ZOROVAL_HASH_USER_ID;
  else process.env.ZOROVAL_HASH_USER_ID = savedEnv.hash;
  if (savedEnv.salt === undefined) delete process.env.ZOROVAL_USER_ID_SALT;
  else process.env.ZOROVAL_USER_ID_SALT = savedEnv.salt;
}

afterEach(async () => {
  restoreEnv();
  await zoroval.shutdown(1000);
});

const gens = (gateway) => gateway.spans().filter((s) => s.attrs["zoroval.observation.type"] === "generation");
const turns = (gateway) => gateway.spans().filter((s) => s.attrs["zoroval.observation.type"] === "turn");

test("pure-JS hmacSha256Hex matches Node crypto and cross-SDK golden vectors", async () => {
  const { hmacSha256Hex, normalizeUserId } = await import("../.test-build/internal.js");

  const cases = [
    ["", ""],
    ["zoroval:user_id:v1", "alice@example.com"],
    ["my-app-salt", "alice@example.com"],
    ["key", "The quick brown fox jumps over the lazy dog"],
    ["salt-with-unicode-\u00e9-\u2603", "user-\u0928\u092e\u0938\u094d\u0924\u0947-\u6771\u4eac-\ud83d\ude80"],
    ["k".repeat(65), "message with long key over block size"],
    ["k".repeat(130), "m".repeat(500)],
  ];
  for (const [key, msg] of cases) {
    assert.equal(
      hmacSha256Hex(key, msg),
      createHmac("sha256", key).update(msg, "utf8").digest("hex"),
    );
  }

  // Exact cross-SDK golden vectors.
  assert.equal(normalizeUserId("alice@example.com", { hashUserId: true, userIdSalt: "zoroval:user_id:v1" }), "u_e20667920c3736fb");
  assert.equal(normalizeUserId("alice@example.com", { hashUserId: true, userIdSalt: "my-app-salt" }), "u_a51ab34cc9ea5781");
  assert.equal(normalizeUserId("  alice@example.com  ", { hashUserId: true, userIdSalt: "zoroval:user_id:v1" }), "u_e20667920c3736fb");

  // Idempotent on already-hashed u_<16 hex>, hashes non-matching strings.
  assert.equal(normalizeUserId("u_0123456789abcdef", { hashUserId: true, userIdSalt: "my-app-salt" }), "u_0123456789abcdef");
  assert.equal(normalizeUserId("  u_0123456789abcdef  ", { hashUserId: true, userIdSalt: "my-app-salt" }), "u_0123456789abcdef");
  const shortExpected = "u_" + createHmac("sha256", "my-app-salt").update("u_short", "utf8").digest("hex").slice(0, 16);
  assert.equal(normalizeUserId("u_short", { hashUserId: true, userIdSalt: "my-app-salt" }), shortExpected);
  const upperExpected = "u_" + createHmac("sha256", "my-app-salt").update("u_0123456789ABCDEF", "utf8").digest("hex").slice(0, 16);
  assert.equal(normalizeUserId("u_0123456789ABCDEF", { hashUserId: true, userIdSalt: "my-app-salt" }), upperExpected);

  // Empty, whitespace, null, undefined return undefined.
  assert.equal(normalizeUserId("", { hashUserId: true, userIdSalt: "my-app-salt" }), undefined);
  assert.equal(normalizeUserId("   \t\n ", { hashUserId: true, userIdSalt: "my-app-salt" }), undefined);
  assert.equal(normalizeUserId(null, { hashUserId: true, userIdSalt: "my-app-salt" }), undefined);
  assert.equal(normalizeUserId(undefined, { hashUserId: true, userIdSalt: "my-app-salt" }), undefined);

  // Empty salt falls back to default salt constant.
  assert.equal(normalizeUserId("alice@example.com", { hashUserId: true, userIdSalt: "" }), "u_e20667920c3736fb");
});

test("default OFF sends raw trimmed userId and skips empty/whitespace", async () => {
  const gateway = await startGateway();
  delete process.env.ZOROVAL_HASH_USER_ID;
  delete process.env.ZOROVAL_USER_ID_SALT;
  zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, ...fast });

  await zoroval.conversation("c1", { userId: "  alice@example.com  " }, () =>
    zoroval.turn(() => {}),
  );
  await zoroval.conversation("c2", { userId: "   " }, () =>
    zoroval.turn(() => {}),
  );
  await zoroval.conversation("c3", () =>
    zoroval.turn((t) => {
      t.setUser("  bob@example.com ");
    }),
  );
  await zoroval.conversation("c4", () => {
    zoroval.setUser("  carol@example.com  ");
    return zoroval.turn(() => {});
  });
  await zoroval.flush(3000);

  const byConv = new Map(turns(gateway).map((s) => [s.attrs["zoroval.conversation.id"], s]));
  assert.equal(byConv.get("c1").attrs["zoroval.user.id"], "alice@example.com");
  assert.equal(byConv.get("c1").attrs["user.id"], "alice@example.com");
  assert.equal("zoroval.user.id" in byConv.get("c2").attrs, false);
  assert.equal("user.id" in byConv.get("c2").attrs, false);
  assert.equal(byConv.get("c3").attrs["zoroval.user.id"], "bob@example.com");
  assert.equal(byConv.get("c4").attrs["zoroval.user.id"], "carol@example.com");
  await gateway.close();
});

test("opt-in hashUserId hashes conversation, turn, trace, setUser, obs.setUser, obs.update and stays independent of apiKey", async () => {
  const gateway = await startGateway();
  zoroval.init({ apiKey: OTHER_KEY, ingestUrl: gateway.url, hashUserId: true, ...fast });

  await zoroval.conversation("c1", { userId: "  alice@example.com  " }, () =>
    zoroval.turn(() => {}),
  );
  await zoroval.conversation("c2", () =>
    zoroval.turn({ userId: "alice@example.com" }, () => {}),
  );
  await zoroval.conversation("c3", () => {
    zoroval.setUser("alice@example.com");
    return zoroval.turn(() => {});
  });
  await zoroval.conversation("c4", () =>
    zoroval.turn((t) => {
      t.setUser("alice@example.com");
    }),
  );
  await zoroval.conversation("c5", () =>
    zoroval.turn((t) => {
      t.update({ userId: "u_e20667920c3736fb" });
    }),
  );
  await zoroval.trace({ name: "job", userId: "alice@example.com" }, () => {});
  await zoroval.flush(3000);

  for (const s of gateway.spans()) {
    assert.equal(s.attrs["zoroval.user.id"], "u_e20667920c3736fb", s.name);
    assert.equal(s.attrs["user.id"], "u_e20667920c3736fb", s.name);
  }
  await gateway.close();
});

test("env vars ZOROVAL_HASH_USER_ID (strict truthy) and ZOROVAL_USER_ID_SALT work and explicit false overrides env", async () => {
  for (const truthy of ["1", "true", "TRUE", " yes ", "On"]) {
    const gateway = await startGateway();
    process.env.ZOROVAL_HASH_USER_ID = truthy;
    process.env.ZOROVAL_USER_ID_SALT = "my-app-salt";
    zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, ...fast });
    await zoroval.conversation("c", { userId: "alice@example.com" }, () => zoroval.turn(() => {}));
    await zoroval.flush(3000);
    assert.equal(turns(gateway)[0].attrs["zoroval.user.id"], "u_a51ab34cc9ea5781", `truthy=${truthy}`);
    await zoroval.shutdown(1000);
    await gateway.close();
  }

  for (const falsy of ["", "0", "false", "no", "off", "maybe", "2"]) {
    const gateway = await startGateway();
    process.env.ZOROVAL_HASH_USER_ID = falsy;
    process.env.ZOROVAL_USER_ID_SALT = "my-app-salt";
    zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, ...fast });
    await zoroval.conversation("c", { userId: "alice@example.com" }, () => zoroval.turn(() => {}));
    await zoroval.flush(3000);
    assert.equal(turns(gateway)[0].attrs["zoroval.user.id"], "alice@example.com", `falsy=${falsy}`);
    await zoroval.shutdown(1000);
    await gateway.close();
  }

  // Explicit hashUserId: false overrides env var.
  const gateway = await startGateway();
  process.env.ZOROVAL_HASH_USER_ID = "true";
  process.env.ZOROVAL_USER_ID_SALT = "my-app-salt";
  zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, hashUserId: false, ...fast });
  await zoroval.conversation("c", { userId: "alice@example.com" }, () => zoroval.turn(() => {}));
  await zoroval.flush(3000);
  assert.equal(turns(gateway)[0].attrs["zoroval.user.id"], "alice@example.com");
  await gateway.close();
});

test("wrapOpenAI fallback extracts user and safety_identifier, hashes when enabled, and explicit userId wins", async () => {
  const fake = await startFakeOpenAI();
  const gateway = await startGateway();
  zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, hashUserId: true, userIdSalt: "my-app-salt", ...fast });
  const openai = zoroval.wrapOpenAI(new OpenAI({ apiKey: "sk-test", baseURL: fake.url, maxRetries: 0 }));

  // 1. Chat fallback from `user`
  await zoroval.conversation("c1", () =>
    zoroval.turn(() =>
      openai.chat.completions.create({
        model: "gpt-test",
        user: "  alice@example.com  ",
        safety_identifier: "sid-should-lose",
        messages: [{ role: "user", content: "hi" }],
      }),
    ),
  );
  // 2. Chat fallback from `safety_identifier` when `user` is whitespace
  await zoroval.conversation("c2", () =>
    zoroval.turn(() =>
      openai.chat.completions.create({
        model: "gpt-test",
        user: "   ",
        safety_identifier: "sid-chat",
        messages: [{ role: "user", content: "hi" }],
      }),
    ),
  );
  // 3. Responses fallback from `safety_identifier`
  await zoroval.conversation("c3", () =>
    zoroval.turn(() =>
      openai.responses.create({
        model: "gpt-test",
        safety_identifier: "sid-resp",
        input: "hi",
      }),
    ),
  );
  // 4. Explicit conversation userId wins
  await zoroval.conversation("c4", { userId: "explicit-conv" }, () =>
    zoroval.turn(() =>
      openai.chat.completions.create({
        model: "gpt-test",
        user: "alice@example.com",
        messages: [{ role: "user", content: "hi" }],
      }),
    ),
  );
  // 5. Explicit turn userId wins
  await zoroval.conversation("c5", () =>
    zoroval.turn({ userId: "explicit-turn" }, () =>
      openai.responses.create({
        model: "gpt-test",
        user: "alice@example.com",
        input: "hi",
      }),
    ),
  );
  // 6. Explicit setUser() wins
  await zoroval.conversation("c6", () =>
    zoroval.turn((t) => {
      t.setUser("explicit-set");
      return openai.chat.completions.create({
        model: "gpt-test",
        user: "alice@example.com",
        messages: [{ role: "user", content: "hi" }],
      });
    }),
  );
  await zoroval.flush(3000);

  const hash = (raw) => "u_" + createHmac("sha256", "my-app-salt").update(raw, "utf8").digest("hex").slice(0, 16);
  const byConvGen = new Map(gens(gateway).map((s) => [s.attrs["zoroval.conversation.id"], s]));
  const byConvTurn = new Map(turns(gateway).map((s) => [s.attrs["zoroval.conversation.id"], s]));

  assert.equal(byConvGen.get("c1").attrs["zoroval.user.id"], "u_a51ab34cc9ea5781");
  assert.equal(byConvGen.get("c1").attrs["user.id"], "u_a51ab34cc9ea5781");
  assert.equal(byConvGen.get("c2").attrs["zoroval.user.id"], hash("sid-chat"));
  assert.equal(byConvGen.get("c3").attrs["zoroval.user.id"], hash("sid-resp"));

  assert.equal(byConvTurn.get("c4").attrs["zoroval.user.id"], hash("explicit-conv"));
  assert.equal("zoroval.user.id" in byConvGen.get("c4").attrs, false);
  assert.equal(byConvTurn.get("c5").attrs["zoroval.user.id"], hash("explicit-turn"));
  assert.equal("zoroval.user.id" in byConvGen.get("c5").attrs, false);
  assert.equal(byConvTurn.get("c6").attrs["zoroval.user.id"], hash("explicit-set"));
  assert.equal("zoroval.user.id" in byConvGen.get("c6").attrs, false);

  await gateway.close();
  await fake.close();
});

test("wrapFetch fallback extracts user and safety_identifier (deferred path) and respects explicit userId", async () => {
  const fake = await startFakeOpenAI();
  const gateway = await startGateway();
  zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, hashUserId: true, userIdSalt: "my-app-salt", ...fast });
  const tracedFetch = zoroval.wrapFetch(globalThis.fetch, { baseURLs: [fake.url] });
  const post = (path, body) =>
    tracedFetch(`${fake.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sk-test" },
      body: JSON.stringify(body),
    });

  await zoroval.conversation("f1", () =>
    zoroval.turn(async () => {
      await (await post("/chat/completions", { model: "gpt-test", user: "alice@example.com", messages: [{ role: "user", content: "hi" }] })).json();
    }),
  );
  await zoroval.conversation("f2", () =>
    zoroval.turn(async () => {
      await (await post("/responses", { model: "gpt-test", safety_identifier: "sid-fetch", input: "hi" })).json();
    }),
  );
  await zoroval.conversation("f3", { userId: "explicit-fetch" }, () =>
    zoroval.turn(async () => {
      await (await post("/chat/completions", { model: "gpt-test", user: "alice@example.com", messages: [{ role: "user", content: "hi" }] })).json();
    }),
  );
  await zoroval.flush(3000);

  const hash = (raw) => "u_" + createHmac("sha256", "my-app-salt").update(raw, "utf8").digest("hex").slice(0, 16);
  const byConvGen = new Map(gens(gateway).map((s) => [s.attrs["zoroval.conversation.id"], s]));
  const byConvTurn = new Map(turns(gateway).map((s) => [s.attrs["zoroval.conversation.id"], s]));

  assert.equal(byConvGen.get("f1").attrs["zoroval.user.id"], "u_a51ab34cc9ea5781");
  assert.equal(byConvGen.get("f1").attrs["user.id"], "u_a51ab34cc9ea5781");
  assert.equal(byConvGen.get("f2").attrs["zoroval.user.id"], hash("sid-fetch"));
  assert.equal(byConvTurn.get("f3").attrs["zoroval.user.id"], hash("explicit-fetch"));
  assert.equal("zoroval.user.id" in byConvGen.get("f3").attrs, false);

  await gateway.close();
  await fake.close();
});

anthropicTest("wrapAnthropic fallback extracts metadata.user_id, hashes when enabled, and explicit userId wins", async () => {
  const fake = await startFakeAnthropic();
  const gateway = await startGateway();
  zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, hashUserId: true, userIdSalt: "my-app-salt", ...fast });
  const anthropic = zoroval.wrapAnthropic(new Anthropic({ apiKey: "sk-ant-test", baseURL: fake.url, maxRetries: 0 }));

  await zoroval.conversation("a1", () =>
    zoroval.turn(() =>
      anthropic.messages.create({
        model: "claude-test",
        max_tokens: 100,
        metadata: { user_id: "  alice@example.com  " },
        messages: [{ role: "user", content: "hi" }],
      }),
    ),
  );
  await zoroval.conversation("a2", { userId: "explicit-ant" }, () =>
    zoroval.turn(() =>
      anthropic.messages.create({
        model: "claude-test",
        max_tokens: 100,
        metadata: { user_id: "alice@example.com" },
        messages: [{ role: "user", content: "hi" }],
      }),
    ),
  );
  await zoroval.flush(3000);

  const hash = (raw) => "u_" + createHmac("sha256", "my-app-salt").update(raw, "utf8").digest("hex").slice(0, 16);
  const byConvGen = new Map(gens(gateway).map((s) => [s.attrs["zoroval.conversation.id"], s]));
  const byConvTurn = new Map(turns(gateway).map((s) => [s.attrs["zoroval.conversation.id"], s]));

  assert.equal(byConvGen.get("a1").attrs["zoroval.user.id"], "u_a51ab34cc9ea5781");
  assert.equal(byConvGen.get("a1").attrs["user.id"], "u_a51ab34cc9ea5781");
  assert.equal(byConvTurn.get("a2").attrs["zoroval.user.id"], hash("explicit-ant"));
  assert.equal("zoroval.user.id" in byConvGen.get("a2").attrs, false);

  await gateway.close();
  await fake.close();
});

test("provider fallback sends raw trimmed userId when hashUserId is off", async () => {
  const fake = await startFakeOpenAI();
  const gateway = await startGateway();
  zoroval.init({ apiKey: KEY, ingestUrl: gateway.url, ...fast });
  const openai = zoroval.wrapOpenAI(new OpenAI({ apiKey: "sk-test", baseURL: fake.url, maxRetries: 0 }));

  await zoroval.conversation("r1", () =>
    zoroval.turn(() =>
      openai.chat.completions.create({
        model: "gpt-test",
        user: "  alice@example.com  ",
        messages: [{ role: "user", content: "hi" }],
      }),
    ),
  );
  await zoroval.flush(3000);

  assert.equal(gens(gateway)[0].attrs["zoroval.user.id"], "alice@example.com");
  assert.equal(gens(gateway)[0].attrs["user.id"], "alice@example.com");

  await gateway.close();
  await fake.close();
});
