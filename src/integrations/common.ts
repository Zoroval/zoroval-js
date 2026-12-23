/**
 * Shared pieces of the provider wrappers: the generation span, stream watching, small helpers.
 * Mirrors `integrations/_common.py`. Rules every wrapper follows:
 * - Never throw into the app. Our code runs inside `safe()`; the provider's own errors pass through
 *   unchanged.
 * - No duplicate spans. If a generation span is already open (`wrapOpenAI` plus `wrapFetch`, or
 *   `parse()` calling `create()`), no second one is made.
 *
 * Deviations from `_common.py`:
 * - No other instrumentation to detect (Langfuse, OpenInference, contrib instrumentors): the only
 *   open generation that can exist here is our own, so "foreign span" becomes "own open span".
 * - The span is the SDK's own `Span`, opened with `startGeneration()` (context.ts); there is no
 *   `attach()`/`detach()`, the provider call runs inside `gen.run()`.
 * - Streams are not wrapped in a proxy class. The stream object the app gets back is the provider's
 *   own, with its iterator watched in place (`watchIterator`), so `instanceof`, `controller`,
 *   `tee()` and `toReadableStream()` keep working. Python's `__del__` has no JavaScript equivalent:
 *   a stream nobody reads ends its span only when `startGeneration()`'s open-work timer lets go.
 * - An app-initiated abort (`AbortError`, `APIUserAbortError`) ends the span without ERROR status.
 * - Counts that Python reads as `int` (`temperature: 1.0`) are integers here: JavaScript has no
 *   float/int distinction, so a whole-number double is sent as an integer.
 */

import {
  PENDING, USER_ID, contentAllowed, contentField, normalizeUserId, recordError, registerToolCalls, scrubText, setContent, setField, startGeneration,
} from "../context.js";
import type { GenerationHandle } from "../context.js";
import type { Config } from "../config.js";
import { Deferred, deferrable } from "../deferred.js";
import { applyRedact, dumps, fit } from "../json.js";
import type { Captured } from "../json.js";
import { nowMs } from "../runtime.js";
import { getState } from "../state.js";
import type { AttrValue } from "../span.js";
import { internalError } from "../util.js";

export type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- provider payloads are untyped JSON

export const given = (value: unknown): boolean => value !== undefined && value !== null;

/** `obj[key]`, or `fallback` (null, like Python's None) when missing or null. */
export function get(obj: Json, key: string, fallback: Json = null): Json {
  const value = obj === null || obj === undefined ? undefined : obj[key];
  return given(value) ? value : fallback;
}

export function safe<T>(where: string, fn: () => T): T | undefined {
  try {
    return fn();
  } catch (error) {
    internalError(where, error);
    return undefined;
  }
}

/** The app cancelled the call; that is not a failure of the provider. */
export function cancelled(error: unknown): boolean {
  const name = error instanceof Error ? error.name : "";
  return name === "AbortError" || name === "APIUserAbortError";
}

export interface FinishFields {
  responseId?: unknown;
  model?: unknown;
  finishReasons?: unknown[];
  outputMessages?: unknown[];
  toolCalls?: { id: unknown; name: unknown; arguments?: unknown }[];
  usage?: Record<string, unknown>;
  error?: unknown;
}

/** Stop sequences are the app's text: they go through `redact` too. */
function clean<T extends Record<string, AttrValue | null>>(request: T, cfg?: Config): T {
  const stop = request["gen_ai.request.stop_sequences"];
  return Array.isArray(stop) ? { ...request, "gen_ai.request.stop_sequences": stop.map((text) => scrubText(text, cfg)) } : request;
}

type ToolCall = { id?: unknown; name?: unknown; arguments?: unknown };

/** Arguments are content: they go through `redact` like every other field, and are dropped when it throws. */
function toolCallsField(calls: unknown, cfg: Config): Captured {
  let redacted = false;
  const listed = (calls as ToolCall[]).map((c) => {
    const call: ToolCall = { id: c.id ?? null, name: c.name ?? null };
    if (given(c.arguments)) {
      const [args, changed, ok] = applyRedact(cfg.redact, c.arguments);
      redacted = redacted || changed;
      if (ok) call.arguments = args;
    }
    return call;
  });
  const [text, cut] = fit(dumps(listed), cfg.maxContentBytes);
  return { text, redacted, truncatedBytes: cut };
}

/** What a request says about its call. Content is [attribute, raw value, how to build what is recorded]. */
export interface CallRequest {
  model: unknown;
  attributes: Record<string, AttrValue>;
  content: [key: string, value: Json, build?: (value: Json) => unknown][];
}

/** Open the span for a request that has been read. */
export function openCall(provider: string, request: CallRequest): Generation {
  const gen = new Generation(provider, request.model, request.attributes);
  for (const [key, value, build] of request.content) gen.content(key, value, build);
  return gen;
}

/** Attach the first non-empty provider fallback user id when no explicit user id is active. */
export function attachFallbackUser(
  attrs: Record<string, AttrValue>, hasUser: boolean, cfg: Config | undefined, ...candidates: unknown[]
): void {
  if (hasUser) return;
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const userId = normalizeUserId(candidate, cfg);
    if (userId) {
      attrs[USER_ID] = userId;
      attrs["user.id"] = userId;
      return;
    }
  }
}

/** One LLM call as a GenAI semconv CLIENT span. */
export class Generation {
  private handle: GenerationHandle | null = null;
  private started = nowMs();
  private firstChunk: number | null = null;
  private done = false;
  private callsKnown = (): void => {};
  private own = 0; // our own time inside the call, in ms: it runs from working() to idle()
  private since: number | null = nowMs();

  constructor(provider: string, model: unknown, request: Record<string, AttrValue | null>, operation = "chat") {
    const modelName = given(model) ? String(model) : "";
    const attrs: Record<string, AttrValue> = {};
    for (const [key, value] of Object.entries(clean(request))) if (value !== null && value !== undefined) attrs[key] = value;
    this.handle = startGeneration(
      `${operation} ${modelName}`.trim(),
      { "gen_ai.operation.name": operation, "gen_ai.provider.name": provider, "gen_ai.request.model": modelName },
      attrs,
    );
  }

  get active(): boolean {
    return this.handle !== null;
  }

  /** Our code runs from now, or from `since`, until idle(). */
  working(since?: number): void {
    this.since = since ?? this.since ?? nowMs();
  }

  /** The provider's or the app's code runs from now on. */
  idle(): void {
    if (this.since !== null) this.own += nowMs() - this.since;
    this.since = null;
  }

  /** Run the provider call with this span current. */
  run<T>(fn: () => T): T {
    this.idle();
    try {
      return this.handle ? this.handle.run(fn) : fn();
    } finally {
      this.working();
    }
  }

  content(key: string, value: unknown, build?: (value: Json) => unknown): void {
    if (this.handle && given(value)) setContent(this.handle.obs, key, value, build);
  }

  /**
   * Leave reading the request until the span is sent. `read` returns null when it was not a model call:
   * the span is then dropped. `size` is the size of the unread request.
   */
  describeLater(size: number, read: () => CallRequest | null): void {
    const span = this.handle?.span;
    const cfg = getState()?.cfg;
    if (!span || !cfg || !deferrable(cfg)) return;
    const work = (span.deferred ??= new Deferred(cfg));
    work.size += size;
    work.prepare = () => {
      const request = read();
      if (!request) return false;
      const model = given(request.model) ? String(request.model) : "";
      span.name = `${span.name} ${model}`.trim();
      Object.assign(span.attributes, clean(request.attributes, cfg), { "gen_ai.request.model": model });
      for (const [key, value, build] of request.content) if (given(value)) work.set(key, [value, 0], contentField(build));
      return true;
    };
  }

  set(key: string, value: AttrValue | null): void {
    if (this.handle && value !== null) this.handle.span.setAttribute(key, value);
  }

  setError(message: string): void {
    this.handle?.span.setError(scrubText(message.slice(0, 32768)));
  }

  markFirstChunk(): void {
    if (this.firstChunk === null) this.firstChunk = nowMs();
  }

  /**
   * The app has the reply, or its stream, before the tool calls in it are known: tool runs wait for finish().
   * `anyTurn`: also those of later turns in the conversation, for a reply that is read in the background.
   */
  expectCalls(anyTurn: boolean): void {
    const obs = this.handle?.obs;
    if (obs) this.callsKnown = PENDING.expect({ traceId: obs.traceId, conversation: anyTurn ? obs.conversationId : null });
  }

  finish(fields: FinishFields = {}): void {
    const handle = this.handle;
    if (!handle || this.done) return;
    this.done = true;
    const span = handle.span;
    try {
      if (fields.responseId) span.setAttribute("gen_ai.response.id", String(fields.responseId));
      if (fields.model) span.setAttribute("gen_ai.response.model", String(fields.model));
      const reasons = (fields.finishReasons ?? []).filter(Boolean).map(String);
      if (reasons.length) span.setAttribute("gen_ai.response.finish_reasons", reasons);
      for (const [key, value] of Object.entries(fields.usage ?? {})) {
        if (typeof value === "number" && Number.isFinite(value)) span.setAttribute(`gen_ai.usage.${key}`, Math.trunc(value));
      }
      if (this.firstChunk !== null) span.setAttribute("gen_ai.response.time_to_first_chunk", (this.firstChunk - this.started) / 1000);
      if (fields.outputMessages?.length) setContent(handle.obs, "gen_ai.output.messages", fields.outputMessages);
      const calls = fields.toolCalls ?? [];
      if (calls.length) {
        const listed = contentAllowed(handle.obs) ? calls : calls.map(({ id, name }) => ({ id, name }));
        setField(span, "zoroval.tool_calls", listed, toolCallsField);
        // Now, not later: the app may run the tool as soon as it has the reply.
        registerToolCalls(handle.obs, calls.map((c) => ({ id: c.id as string, name: c.name as string, arguments: c.arguments })));
      }
      if (given(fields.error) && !cancelled(fields.error)) recordError(span, fields.error);
    } catch (error) {
      internalError("generation.finish", error);
    } finally {
      safe("tool_calls.known", this.callsKnown);
      this.idle();
      span.setAttribute("zoroval.sdk.overhead_us", Math.min(Math.round(this.own * 1000), 60_000_000));
      handle.end();
    }
  }

  fail(error: unknown): void {
    this.finish({ error });
  }
}

type Iter = { next(...args: unknown[]): Promise<IteratorResult<Json>>; return?(value?: unknown): Promise<IteratorResult<Json>>; throw?(error?: unknown): Promise<IteratorResult<Json>> };

/**
 * Pass an async iterator's events through unchanged and give each to `observe`; `finish(error)` runs
 * once when the stream ends, fails, or the reader stops early (`break`, `return()`). Iterators that share
 * a `latch` may be nested: only the first one read, the outermost, is watched, so no event counts twice.
 */
export function watchIterator(
  inner: Iter, gen: Generation, observe: (event: Json) => void, finish: (error?: unknown) => void, latch: { watcher?: unknown } = {},
): Iter & { [Symbol.asyncIterator](): unknown } {
  let ended = false;
  const watching = () => (latch.watcher ??= watcher) === watcher;
  const end = (error?: unknown) => {
    if (ended || !watching()) return;
    ended = true;
    gen.working();
    safe("stream.finish", () => finish(error));
  };
  const watcher = {
    async next(...args: unknown[]) {
      if (!watching()) return inner.next(...args);
      let result: IteratorResult<Json>;
      try {
        result = await inner.next(...args);
      } catch (error) {
        end(error);
        throw error;
      }
      if (result.done) end();
      else {
        gen.working();
        gen.markFirstChunk();
        safe("stream.observe", () => observe(result.value));
        gen.idle();
      }
      return result;
    },
    async return(value?: unknown) {
      try {
        return inner.return ? await inner.return(value) : { done: true as const, value };
      } finally {
        end();
      }
    },
    async throw(error?: unknown) {
      try {
        if (inner.throw) return await inner.throw(error);
        throw error;
      } finally {
        end(error);
      }
    },
    [Symbol.asyncIterator]() {
      return watcher;
    },
  };
  return watcher;
}

export function textPart(text: unknown): Json {
  return { type: "text", content: text };
}

/** Media is not captured in v1: a placeholder keeps the message shape. */
export function mediaPart(kind: string, detail: unknown = null): Json {
  const part: Json = { type: kind, content: `[${kind} omitted]` };
  if (typeof detail === "string" && detail && !detail.startsWith("data:")) part.uri = detail;
  return part;
}

/** Rebuilds a streamed reply from its events; `finish` runs once. */
export interface StreamState {
  observe(event: Json): void;
  finish(error?: unknown): void;
}

/** How one provider API reads a request and its result (openai.ts, anthropic.ts). */
export interface CallMapper {
  start(body: Json): Generation;
  finish(gen: Generation, result: Json): void;
  stream(gen: Generation): StreamState;
}

const WRAPPED = Symbol.for("zoroval.wrapped");
type Fn = (this: unknown, ...args: unknown[]) => unknown;

const isStream = (value: Json): boolean =>
  value !== null && typeof value === "object" && !("choices" in value) && !("output" in value) && !("content" in value) &&
  (typeof value[Symbol.asyncIterator] === "function" || typeof value.iterator === "function");

/**
 * Watch the events of the provider's stream object in place; the app keeps reading the same object.
 * The Stainless clients (openai, @anthropic-ai/sdk) keep the generator in `iterator`, which `for await`
 * reaches through the class's Symbol.asyncIterator. Chat streams of openai 7 also have a
 * Symbol.asyncIterator of their own: it reads `iterator` up to 7.79 (where `tee()` skips it) and the
 * response body itself from 7.80. So both are watched, as one. A stream without its own is not given one:
 * the library's helpers treat such a stream as changed by the app.
 */
function watchStream(stream: Json, gen: Generation, state: StreamState): void {
  const latch: { watcher?: unknown } = {};
  const watch = (key: string | symbol) => {
    const original = stream[key];
    stream[key] = () => watchIterator(original.call(stream), gen, state.observe, state.finish, latch);
  };
  const plain = typeof stream.iterator !== "function";
  if (!plain) watch("iterator");
  if (plain || Object.prototype.hasOwnProperty.call(stream, Symbol.asyncIterator)) watch(Symbol.asyncIterator);
  // Aborted before anything read it: no iterator will report the end.
  stream.controller?.signal?.addEventListener?.("abort", () => {
    if (!latch.watcher) safe("stream.finish", () => state.finish());
  }, { once: true });
}

/**
 * Attach the span to the provider's returned promise without changing it. A Stainless `APIPromise`
 * reads the body only through `parse()`, so that is where the parsed value is seen; `asResponse()`
 * (raw body for the app) ends the span without content. The libraries' helpers derive new promises
 * with `_thenUnwrap()`: those are hooked the same way. Any other promise is observed with `then`.
 */
function observeCall(call: Json, gen: Generation, mapper: CallMapper, where: string): void {
  let seen = false;
  const onValue = (value: Json) => {
    if (seen) return;
    seen = true;
    gen.working();
    try {
      if (value === null) gen.finish(); // raw response: the app reads the bytes itself
      else if (isStream(value)) {
        gen.expectCalls(false);
        watchStream(value, gen, mapper.stream(gen));
      }
      else mapper.finish(gen, value);
    } catch (error) {
      internalError(`${where}.finish`, error);
      gen.finish();
    } finally {
      gen.idle();
    }
  };
  const onError = (error: unknown) => {
    if (seen) return;
    seen = true;
    gen.working();
    gen.fail(error);
  };
  const hook = (promise: Json): void => {
    const { parse, asResponse, _thenUnwrap } = promise;
    let requested = false;
    promise.parse = function (this: unknown, ...args: unknown[]) {
      const result = parse.apply(this, args);
      if (!requested) {
        requested = true;
        (result as Promise<unknown>).then(onValue, onError);
      }
      return result;
    };
    promise.asResponse = function (this: unknown, ...args: unknown[]) {
      const result = asResponse.apply(this, args);
      if (!requested) {
        requested = true;
        (result as Promise<unknown>).then(() => onValue(null), onError);
      }
      return result;
    };
    if (typeof _thenUnwrap === "function") {
      promise._thenUnwrap = function (this: unknown, ...args: unknown[]) {
        const derived = _thenUnwrap.apply(this, args);
        if (derived && typeof derived.parse === "function") hook(derived);
        return derived;
      };
    }
  };
  if (call && typeof call.parse === "function" && typeof call.asResponse === "function") hook(call);
  else if (call && typeof call.then === "function") call.then(onValue, onError);
}

/**
 * Patch `owner[method]` of one client instance. The wrap checks the SDK state on each call: `init()` may
 * run after a module-level wrap, and with no key the call goes straight to the original method.
 */
export function wrapMethod(owner: Json, method: string, mapper: CallMapper, where: string): void {
  const original = owner?.[method] as Fn | undefined;
  if (typeof original !== "function" || (original as Json)[WRAPPED]) return;
  const wrapper: Fn = function (this: unknown, ...args) {
    if (!getState()) return original.apply(this, args);
    const begun = nowMs();
    let gen: Generation | undefined;
    try {
      gen = mapper.start(args[0]);
      gen.working(begun);
    } catch (error) {
      internalError(`${where}.start`, error);
    }
    if (!gen || !gen.active) return original.apply(this, args);
    let call: unknown;
    try {
      call = gen.run(() => original.apply(this, args));
    } catch (error) {
      gen.fail(error);
      throw error;
    }
    safe(`${where}.observe`, () => observeCall(call, gen!, mapper, where));
    gen.idle();
    return call;
  };
  (wrapper as Json)[WRAPPED] = true;
  owner[method] = wrapper;
}

/** Host of a client's base URL, and its port when the URL names one. */
export function hostOf(baseURL: unknown): { host?: string; port?: number } {
  try {
    const url = new URL(String(baseURL));
    return url.port ? { host: url.hostname, port: Number(url.port) } : { host: url.hostname };
  } catch {
    return {};
  }
}

const OPAQUE = new Set(["encrypted_content", "encrypted_index", "encrypted_stdout"]);

/**
 * Plain JSON with inline media and opaque blobs replaced: a `data:` URL becomes "[media omitted]", base64
 * data (a fetched PDF, a screenshot) "[base64 omitted]", and the providers' `encrypted_*` fields are dropped.
 * Tool results of provider-run tools and citations go through it (the same rule as Python's `strip_inline_media`).
 */
export function stripInlineMedia(value: Json): Json {
  if (typeof value === "string") return value.startsWith("data:") ? "[media omitted]" : value;
  if (Array.isArray(value)) return value.map(stripInlineMedia);
  if (value === null || typeof value !== "object") return value;
  const out: Json = {};
  for (const [key, item] of Object.entries(value)) {
    if (OPAQUE.has(key)) continue;
    out[key] = key === "data" && value.type === "base64" ? "[base64 omitted]" : stripInlineMedia(item);
  }
  return out;
}
