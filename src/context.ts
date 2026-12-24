/**
 * Public context API: conversation(), turn(), trace(), step(), tool(), and trace attributes.
 *
 * - conversation(id, fn) groups every turn inside `fn` into one Zoroval trace (design 6.5). It makes
 *   no span itself: a conversation outlives one request.
 * - turn() is the root span of one user turn. trace() is the root of one run (agents, batch jobs);
 *   inside a conversation it acts as a turn.
 * - step() and tool() are child spans.
 *
 * Deviations from `_context.py`: Python's `with` blocks and decorators become callbacks, because a
 * callback is the one shape that carries context safely across `await` in every runtime; context
 * lives in AsyncLocalStorage instead of contextvars (one store per call: conversation, current root
 * and current span); there is no OpenTelemetry span, the SDK's own `Span` is used; a callback's
 * return value is not captured as output (call `obs.setOutput()`), so nothing is sent unasked.
 * Without AsyncLocalStorage (a Worker missing `nodejs_als`) turns stay ungrouped, never mixed.
 * Conversation-level metadata is applied to each root span (Python stores it but never sends it).
 *
 * Added for the OpenAI integrations (integrations/): `startGeneration()` opens a generation span under
 * the current span, the counterpart of Python's `Generation.__init__`; every open generation counts as
 * open work for flush(). `tool()` links a call that the model registered after the tool started or
 * ended (a streamed reply is read in the background), which Python never needs because it registers
 * before `create()` returns. `recordError` names the error by its class when `name` is the default
 * "Error" (openai's `RateLimitError`), the way Python records `__qualname__`.
 */

import { Deferred, deferrable, mergeCaptured, snapshot } from "./deferred.js";
import type { FieldCapture } from "./deferred.js";
import { applyRedact, capture as captureValue, captureInSlices, dumps, fit, toPlain } from "./json.js";
import type { Captured } from "./json.js";
import { DEFAULT_USER_ID_SALT } from "./config.js";
import type { Config } from "./config.js";
import type { Processor } from "./processor.js";
import { RUNTIME, nowMs } from "./runtime.js";
import type { AlsLike } from "./runtime.js";
import { sampleKey, sampleKeep } from "./processor.js";
import { getState } from "./state.js";
import { KIND_CLIENT, KIND_INTERNAL, Span } from "./span.js";
import type { AttrValue } from "./span.js";
import { addCount, guard, hmacSha256Hex, internalError, logOnce, sha256Hex } from "./util.js";

export const MAX_CONVERSATION_ID = 256;
export const MAX_TAGS = 64;
export const MAX_TAG_CHARS = 128;

// Span attribute names (contracts section 6).
export const CONVERSATION_ID = "zoroval.conversation.id";
export const GEN_AI_CONVERSATION_ID = "gen_ai.conversation.id";
export const OBS_TYPE = "zoroval.observation.type";
export const USER_ID = "zoroval.user.id";
export const TAGS = "zoroval.tags";
export const METADATA = "zoroval.metadata";
export const INPUT = "zoroval.input";
export const OUTPUT = "zoroval.output";
export const GROUPING = "zoroval.grouping";
export const TEST = "zoroval.test";
export const RUN_KIND = "zoroval.run.kind";

const AUTOMATED_RUN_KINDS = new Set(["automated", "scheduled", "test"]);

// Conversation ids other tools put on a parent span (design 6.5 "inherited").
const INHERITED_CONVERSATION_KEYS = [
  "zoroval.conversation.id", "gen_ai.conversation.id", "session.id", "langfuse.session.id",
  "anthropic.session.thread.id",
];

type Id = string | number;

export interface ConversationOptions {
  userId?: Id;
  tags?: string[];
  metadata?: Record<string, unknown>;
  /** Mark automated traffic: "automated", "scheduled", or "test" (emits zoroval.run.kind = "automated"). */
  kind?: "automated" | "scheduled" | "test" | string;
}

export interface TurnOptions {
  name?: string;
  input?: unknown;
  userId?: Id;
  tags?: string[];
  metadata?: Record<string, unknown>;
  /** Mark automated traffic: "automated", "scheduled", or "test" (emits zoroval.run.kind = "automated"). */
  kind?: "automated" | "scheduled" | "test" | string;
}

export interface StepOptions {
  input?: unknown;
  metadata?: Record<string, unknown>;
  /** "step" (default), "chain" or "agent". */
  type?: "step" | "chain" | "agent";
  captureInput?: boolean;
}

export interface ToolOptions {
  /** The model's tool-call id. Otherwise the one pending call of the same name is used. */
  callId?: string;
  arguments?: unknown;
  metadata?: Record<string, unknown>;
  captureInput?: boolean;
}

interface ConversationScope {
  id: string;
  userId: string | null;
  tags: string[];
  metadata: Record<string, unknown>;
}

interface Store {
  conversation: ConversationScope | null;
  root: Observation | null;
  span: Span | null;
  test: boolean;
  ignore: boolean;
  runKind: "automated" | null;
}

const EMPTY: Store = { conversation: null, root: null, span: null, test: false, ignore: false, runKind: null };

let als: AlsLike<Store> | null | undefined;

function getAls(): AlsLike<Store> | null {
  if (als === undefined) als = RUNTIME.als ? new RUNTIME.als<Store>() : null;
  return als;
}

function currentStore(): Store {
  return getAls()?.getStore() ?? EMPTY;
}

/** The turns and generations still open in one Worker request (`withZoroval`), so its flush waits for its own. */
export interface RequestScope {
  open: number;
}

let scopeAls: AlsLike<RequestScope> | null | undefined;

function getScopeAls(): AlsLike<RequestScope> | null {
  if (scopeAls === undefined) scopeAls = RUNTIME.als ? new RUNTIME.als<RequestScope>() : null;
  return scopeAls;
}

/** Run `fn` as one request. Null scope when the runtime cannot carry it: flush then waits for all open work. */
export function inRequestScope<T>(fn: () => T): { scope: RequestScope | null; result: T } {
  const scoped = getScopeAls();
  if (!scoped) return { scope: null, result: fn() };
  const scope: RequestScope = { open: 0 };
  return { scope, result: scoped.run(scope, fn) };
}

function noAlsNotice(): void {
  logOnce(
    "no-als",
    "zoroval: this runtime has no AsyncLocalStorage, so conversations cannot be grouped and each turn " +
      "becomes its own trace. On Cloudflare Workers add the `nodejs_als` compatibility flag.",
  );
}

export function currentConversationId(): string | null {
  return currentStore().conversation?.id ?? null;
}

export function normalizeConversationId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  if (!text) return null;
  // Cutting would merge different long ids; a hash keeps them apart and stays stable.
  if (text.length > MAX_CONVERSATION_ID) return "sha256:" + sha256Hex(text);
  return text;
}

const HASHED_USER_ID = /^u_[0-9a-f]{16}$/;

/** Trim and optionally HMAC-SHA256 hash a user id locally (idempotent for `u_<16 hex>`). */
export function normalizeUserId(raw: Id | null | undefined, cfg = getState()?.cfg): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  const value = String(raw).trim();
  if (!value) return undefined;
  if (!cfg?.hashUserId) return value;
  if (HASHED_USER_ID.test(value)) return value;
  return "u_" + hmacSha256Hex(cfg.userIdSalt || DEFAULT_USER_ID_SALT, value).slice(0, 16);
}

/** True when the active conversation, root span, or current span already has an explicit user id. */
export function hasActiveUser(): boolean {
  const store = currentStore();
  return Boolean(
    store.conversation?.userId ||
    store.root?.span?.attributes[USER_ID] ||
    store.root?.span?.attributes["user.id"] ||
    store.span?.attributes[USER_ID] ||
    store.span?.attributes["user.id"],
  );
}

export function normalizeRunKind(raw: unknown): "automated" | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    logOnce("unknown-run-kind", 'zoroval: unknown run kind ignored; expected "automated", "scheduled", or "test".');
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  if (AUTOMATED_RUN_KINDS.has(normalized)) return "automated";
  logOnce(
    "unknown-run-kind",
    `zoroval: unknown run kind "${normalized.slice(0, 64)}" ignored; expected "automated", "scheduled", or "test".`,
  );
  return null;
}

export function cleanTags(tags: Iterable<unknown> | null | undefined): string[] {
  const out: string[] = [];
  for (const tag of tags ?? []) {
    const text = String(tag).slice(0, MAX_TAG_CHARS);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

// ---------------------------------------------------------------------------- capture helpers

/** False when content must not be serialized for this span (tracing off, span ended, or sampled out). */
export function contentAllowed(obs: Observation): boolean {
  const state = getState();
  if (!state || !obs.span || obs.span.ended) return false;
  if (state.cfg.sampleRate < 1) {
    return sampleKeep(sampleKey(obs.conversationId, obs.span.traceId), state.cfg.sampleRate);
  }
  return true;
}

type Build = (value: any) => unknown; // eslint-disable-line @typescript-eslint/no-explicit-any -- provider payloads

/** Redact, serialize and cut `build(value)`. */
export const contentField = (build: Build = (value) => value): FieldCapture => (value, cfg, breathe) => {
  const options = { redact: cfg.redact, limit: cfg.maxContentBytes };
  return breathe ? captureInSlices(build(value), options, breathe) : captureValue(build(value), options);
};

/** Capture `value` (or `build(value)`) into span attribute `key`, with redact and size cap flags. */
export function setContent(obs: Observation, key: string, value: unknown, build?: Build): void {
  if (!obs.span || value === null || value === undefined || !contentAllowed(obs)) return;
  setField(obs.span, key, value, contentField(build), build !== undefined);
}

/**
 * Copy `value` now and capture it when the span is sent; at once if it cannot be copied. `request`: it is
 * part of a provider request, whose inline media is never recorded and so not kept either.
 */
export function setField(span: Span, key: string, value: unknown, capture: FieldCapture, request = false): void {
  const cfg = getState()?.cfg;
  if (!cfg || span.ended) return;
  span.deferred?.fields.delete(key); // set twice: the last value wins
  if (deferrable(cfg)) {
    let copied: [unknown, number] | null = null;
    try {
      copied = snapshot(value, request);
    } catch {
      /* a class instance, a Map, a loop: captured now */
    }
    if (copied) {
      (span.deferred ??= new Deferred(cfg)).set(key, copied, capture);
      return;
    }
  }
  mergeCaptured(span.attributes, key, capture(value, cfg) as Captured); // no pauses asked for: never a promise
}

/** The redact hook on short text outside the content fields: error messages, stacks, stop sequences. */
export function scrubText(text: string, cfg = getState()?.cfg): string {
  const [value, , ok] = applyRedact(cfg?.redact ?? null, text);
  return ok ? (typeof value === "string" ? value : dumps(value)) : "[not sent: redaction failed]";
}

function metadataField(metadata: unknown, cfg: Config): Captured {
  const [value, , ok] = applyRedact(cfg.redact, metadata);
  if (!ok) return { text: null, redacted: false, truncatedBytes: 0 }; // send nothing rather than raw values
  const [text, cut] = fit(dumps(value), cfg.maxMetadataBytes);
  return { text, redacted: false, truncatedBytes: cut };
}

function inheritedConversation(attributes: Record<string, AttrValue> | undefined): string | null {
  if (!attributes) return null;
  for (const key of INHERITED_CONVERSATION_KEYS) {
    const value = attributes[key];
    if (typeof value === "string" && value) return value;
  }
  return null;
}

/** Explicit ids from conversation(); else an id inherited from the current (parent) span. */
function conversationAttributes(store: Store): Record<string, AttrValue> {
  if (store.conversation) {
    return { [CONVERSATION_ID]: store.conversation.id, [GEN_AI_CONVERSATION_ID]: store.conversation.id };
  }
  const inherited = inheritedConversation(store.span?.attributes);
  return inherited ? { [GEN_AI_CONVERSATION_ID]: inherited } : {};
}

function rootAttributes(userId: Id | undefined, tags: string[] | undefined, store: Store): Record<string, AttrValue> {
  const attrs: Record<string, AttrValue> = {};
  const scope = store.conversation;
  const user = normalizeUserId(userId) ?? scope?.userId;
  if (user) {
    attrs[USER_ID] = user;
    attrs["user.id"] = user;
  }
  const all = cleanTags([...(scope?.tags ?? []), ...(tags ?? [])]);
  if (all.length) attrs[TAGS] = all;
  if (store.test) attrs[TEST] = true;
  return attrs;
}

/** Span status ERROR plus a standard `exception` event with a capped stack. */
export function recordError(span: Span, error: unknown): void {
  guard("recordError", () => {
    const limit = getState()?.cfg.maxStackBytes ?? 16 * 1024;
    const isError = error instanceof Error;
    // Libraries often subclass Error without setting `name` (openai's RateLimitError): the class name
    // is what Python records (`__qualname__`).
    const type = isError ? (error.name && error.name !== "Error" ? error.name : error.constructor?.name || "Error") : typeof error;
    const text = isError ? error.message : String(error);
    span.setError(scrubText(`${type}: ${text}`.slice(0, 32768)));
    let stack = isError && typeof error.stack === "string" ? error.stack : "";
    if (stack.length > limit) stack = stack.slice(-limit);
    stack = scrubText(stack);
    span.addEvent("exception", {
      "exception.type": type,
      "exception.message": scrubText(text.slice(0, 32768)),
      "exception.stacktrace": stack,
      "exception.escaped": true,
    });
    span.setAttribute("error.type", type);
  }, undefined);
}

// ---------------------------------------------------------------------------- pending tool calls

interface Place {
  traceId: string;
  conversation: string | null;
}

interface PendingCall extends Place {
  id: string;
  name: string;
  arguments: unknown;
  at: number;
}

interface WaitingRun extends Place {
  span: Span;
  name: string;
  args: unknown;
  replies: Set<Place>;
}

const near = (a: Place, b: Place) => a.traceId === b.traceId || (a.conversation !== null && a.conversation === b.conversation);

/**
 * Tool calls the model asked for and no tool() run has claimed yet. Keyed by trace id and
 * conversation id, so a match never crosses users or requests.
 *
 * The app can have a reply before its calls are known here (`wrapFetch` reads its own copy). A tool that
 * starts then waits for that reply, so it is never linked to an older call of the same name.
 */
class PendingCalls {
  static readonly TTL_MS = 600_000;
  /** A tool run that ended is kept back from export at most this long while the reply is still being read. */
  static readonly HOLD_MS = 2_000;
  static readonly LIMIT = 1024;
  private items: PendingCall[] = [];
  private replies = new Set<Place>(); // replies the app has and we have not read to the end
  private waiting: WaitingRun[] = [];

  add(calls: readonly { id?: string; name?: string; arguments?: unknown }[], traceId: string, conversation: string | null): void {
    const now = Date.now();
    for (const call of calls) {
      if (call.id && call.name) {
        this.items.push({ id: call.id, name: call.name, arguments: call.arguments, traceId, conversation, at: now });
      }
    }
    this.prune(now);
  }

  /** The app has a reply whose calls are not known yet. Returns what to run when they are. */
  expect(reply: Place): () => void {
    this.replies.add(reply);
    return () => {
      this.replies.delete(reply);
      this.waiting = this.waiting.filter((run) => {
        run.replies.delete(reply);
        if (run.replies.size) return true;
        this.link(run, this.claim(run));
        return false;
      });
    };
  }

  /** Link a tool run that starts now to its call: at once, or when the replies it may come from are read. */
  start(span: Span, name: string, args: unknown, conversation: string | null): void {
    const run: WaitingRun = { span, name, args, traceId: span.traceId, conversation, replies: new Set() };
    for (const reply of this.replies) if (near(reply, run)) run.replies.add(reply);
    if (!run.replies.size) return this.link(run, this.claim(run));
    // A reply of another turn is still being read: a call of this turn with these arguments is the one.
    if (![...run.replies].some((reply) => reply.traceId === run.traceId)) {
      const id = this.claim(run, true);
      if (id !== null) return this.link(run, id);
    }
    span.holdUntil = Infinity;
    this.waiting = [...this.waiting, run].slice(-256);
  }

  /** The tool run ended: from now on it waits HOLD_MS at most. */
  ended(span: Span): void {
    if (span.holdUntil) span.holdUntil = nowMs() + PendingCalls.HOLD_MS;
  }

  private link({ span }: WaitingRun, id: string | null): void {
    span.holdUntil = 0;
    if (id !== null) span.attributes["gen_ai.tool.call.id"] = id; // the span may have ended; it is still queued
  }

  private prune(now: number): void {
    this.items = this.items.filter((i) => now - i.at < PendingCalls.TTL_MS).slice(-PendingCalls.LIMIT);
  }

  /** `exact`: only a call of the same trace with the same arguments. */
  private claim(run: WaitingRun, exact = false): string | null {
    this.prune(Date.now());
    let candidates = this.items.filter((i) => i.name === run.name && (exact ? i.traceId === run.traceId : near(i, run)));
    if (exact || (candidates.length > 1 && run.args !== undefined && run.args !== null)) {
      candidates = candidates.filter((i) => sameArguments(i.arguments, run.args));
    }
    if (candidates.length !== 1) return null; // none, or ambiguous: never pair by position
    this.items.splice(this.items.indexOf(candidates[0]!), 1);
    return candidates[0]!.id;
  }

  clear(): void {
    this.items = [];
    this.replies.clear();
    this.waiting = [];
  }
}

function sameArguments(raw: unknown, args: unknown): boolean {
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return dumps(toPlain(parsed)) === dumps(toPlain(args));
  } catch {
    return false;
  }
}

export const PENDING = new PendingCalls();

export function registerToolCalls(
  obs: Observation,
  calls: readonly { id?: string; name?: string; arguments?: unknown }[],
): void {
  if (!calls.length || !obs.span) return;
  guard("registerToolCalls", () => PENDING.add(calls, obs.span!.traceId, obs.conversationId), undefined);
}

/** The current root saw a `previous_response_id`: the turn is grouped by the response chain. */
export function noteResponseChain(): void {
  const store = currentStore();
  if (store.ignore) return;
  if (store.root) store.root.responseChain = true;
}

// ---------------------------------------------------------------------------- Observation

/** Handle to an open span. Every method is safe: it never throws into the app. */
export class Observation {
  /** @internal */ readonly span: Span | null;
  readonly kind: string;
  readonly isRoot: boolean;
  /** @internal */ responseChain = false;
  /** @internal */ inherited = false;
  /** @internal */ readonly conversationId: string | null;
  private metadata: Record<string, unknown> = {};

  /** @internal */
  constructor(span: Span | null, kind: string, isRoot = false, conversationId: string | null = null) {
    this.span = span;
    this.kind = kind;
    this.isRoot = isRoot;
    this.conversationId = conversationId;
  }

  get traceId(): string {
    return this.span?.traceId ?? "";
  }

  get spanId(): string {
    return this.span?.spanId ?? "";
  }

  setInput(value: unknown): void {
    guard("setInput", () => setContent(this, this.kind === "tool" ? "gen_ai.tool.call.arguments" : INPUT, value), undefined);
  }

  setOutput(value: unknown): void {
    guard("setOutput", () => setContent(this, this.kind === "tool" ? "gen_ai.tool.call.result" : OUTPUT, value), undefined);
  }

  setMetadata(metadata: Record<string, unknown>): void {
    guard("setMetadata", () => {
      if (!this.span) return;
      Object.assign(this.metadata, metadata);
      if (Object.keys(this.metadata).length) setField(this.span, METADATA, this.metadata, metadataField);
    }, undefined);
  }

  setUser(userId: Id | null | undefined): void {
    guard("setUser", () => {
      if (!this.span) return;
      const normalized = normalizeUserId(userId);
      if (!normalized) return;
      this.span.setAttribute(USER_ID, normalized);
      this.span.setAttribute("user.id", normalized);
    }, undefined);
  }

  setTags(tags: Iterable<unknown>): void {
    guard("setTags", () => {
      if (!this.span) return;
      const existing = this.span.attributes[TAGS];
      const merged = cleanTags([...(Array.isArray(existing) ? existing : []), ...tags]);
      if (merged.length) this.span.setAttribute(TAGS, merged);
    }, undefined);
  }

  setAttribute(key: string, value: AttrValue): void {
    guard("setAttribute", () => this.span?.setAttribute(key, value), undefined);
  }

  setError(error: unknown): void {
    guard("setError", () => {
      if (!this.span) return;
      if (error instanceof Error) recordError(this.span, error);
      else this.span.setError(scrubText(String(error).slice(0, 32768)));
    }, undefined);
  }

  update(fields: { output?: unknown; metadata?: Record<string, unknown>; userId?: Id; tags?: Iterable<unknown> }): void {
    if (fields.output !== undefined && fields.output !== null) this.setOutput(fields.output);
    if (fields.metadata) this.setMetadata(fields.metadata);
    if (fields.userId !== undefined && fields.userId !== null) this.setUser(fields.userId);
    if (fields.tags) this.setTags(fields.tags);
  }
}

const NOOP = (): Observation => new Observation(null, "noop");

// ---------------------------------------------------------------------------- span scopes

interface SpanSpec {
  kind: "turn" | "trace" | "step" | "tool";
  name?: string;
  input?: unknown;
  userId?: Id;
  tags?: string[];
  metadata?: Record<string, unknown>;
  callId?: string;
  arguments?: unknown;
  captureInput?: boolean;
  obsType?: string;
  runKind?: unknown;
}

interface Started {
  /** Roots only: releases the open-turn count `flush()` waits on. */
  release?: () => void;
  obs: Observation;
  store: Store;
  span: Span;
}

function groupingOf(obs: Observation): string {
  if (obs.conversationId !== null) return "explicit";
  if (obs.inherited) return "inherited";
  if (obs.responseChain) return "response_chain";
  if (obs.kind === "trace") return "not_chat";
  addCount("ungroupedTurns");
  if (!getAls()) noAlsNotice();
  else {
    logOnce(
      "ungrouped-turn",
      "zoroval: turn() ran outside conversation(); each such turn becomes its own trace (ungrouped). " +
        "Wrap the chat handler in zoroval.conversation(chatId, ...).",
    );
  }
  return "ungrouped";
}

function startSpan(spec: SpanSpec): Started | null {
  const state = getState();
  if (!state) return null;
  const store = currentStore();
  if (store.ignore) return null;
  const scope = store.conversation;
  const kind = spec.kind === "trace" && scope ? "turn" : spec.kind;
  let name = spec.name || kind;
  const isRoot = kind === "turn" || kind === "trace";
  const attrs: Record<string, AttrValue> = { [OBS_TYPE]: spec.obsType ?? kind };
  Object.assign(attrs, conversationAttributes(store));
  const runKind = (isRoot ? normalizeRunKind(spec.runKind) : null) ?? store.runKind;
  if (runKind) attrs[RUN_KIND] = runKind;
  if (isRoot) Object.assign(attrs, rootAttributes(spec.userId, spec.tags, store));
  if (kind === "tool") {
    attrs["gen_ai.operation.name"] = "execute_tool";
    attrs["gen_ai.tool.name"] = name;
    attrs["gen_ai.tool.type"] = "function";
    name = `execute_tool ${name}`;
  }
  const span = new Span(name, KIND_INTERNAL, store.span, attrs);
  const obs = new Observation(span, kind, isRoot, scope?.id ?? null);
  if (isRoot) obs.inherited = scope === null && GEN_AI_CONVERSATION_ID in attrs;
  const metadata = isRoot ? { ...(scope?.metadata ?? {}), ...(spec.metadata ?? {}) } : spec.metadata;
  if (metadata && Object.keys(metadata).length) obs.setMetadata(metadata);
  if (kind === "tool") {
    if (spec.callId) span.setAttribute("gen_ai.tool.call.id", String(spec.callId));
    else if (spec.callId === undefined || spec.callId === null) PENDING.start(span, spec.name ?? "", spec.arguments, scope?.id ?? null);
    if (spec.captureInput !== false && spec.arguments !== undefined && spec.arguments !== null) {
      setContent(obs, "gen_ai.tool.call.arguments", spec.arguments);
    }
  } else if (spec.captureInput !== false && spec.input !== undefined && spec.input !== null) {
    setContent(obs, INPUT, spec.input);
  }
  const release = isRoot ? holdOpen(state.processor, OPEN_ROOT_MS) : undefined;
  return { obs, span, release, store: { conversation: scope, root: isRoot ? obs : store.root, span, test: store.test, ignore: false, runKind } };
}

function finishSpan(started: Started, error: unknown, failed: boolean): void {
  const { span, obs } = started;
  try {
    if (failed) recordError(span, error);
    PENDING.ended(span);
    if (obs.isRoot) span.setAttribute(GROUPING, groupingOf(obs));
    if (span.end()) getState()?.processor.onEnd(span);
  } catch (inner) {
    internalError(`${obs.kind}.end`, inner);
  } finally {
    started.release?.();
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === "object" || typeof value === "function") && typeof (value as { then?: unknown }).then === "function";
}

/** Run `fn` inside a new span. The callback's own result and errors pass through unchanged. */
function runSpan<T>(spec: SpanSpec, fn: (obs: Observation) => T): T {
  let started: Started | null = null;
  try {
    started = startSpan(spec);
  } catch (error) {
    internalError(`${spec.kind}.start`, error);
  }
  if (!started) return fn(NOOP());
  const active = started;
  const scoped = getAls();
  if (!scoped && spec.kind !== "step" && spec.kind !== "tool") noAlsNotice();
  let result: T;
  try {
    result = scoped ? scoped.run(active.store, () => fn(active.obs)) : fn(active.obs);
  } catch (error) {
    finishSpan(active, error, true);
    throw error;
  }
  if (result instanceof Promise && result.constructor === Promise) {
    // A plain promise: hand back one that settles after the span ends, so an unhandled rejection is
    // still reported by the runtime as it would be without tracing.
    return result.then(
      (value) => {
        finishSpan(active, null, false);
        return value;
      },
      (error) => {
        finishSpan(active, error, true);
        throw error;
      },
    ) as T;
  }
  if (isThenable(result)) {
    // A promise subclass or other thenable (an SDK's API promise): the app gets its own object back,
    // with its methods, and the span ends on the side. The side never rethrows, which would add a
    // second rejection the app cannot handle.
    try {
      result.then(
        () => finishSpan(active, null, false),
        (error) => finishSpan(active, error, true),
      );
    } catch (error) {
      finishSpan(active, error, true);
    }
    return result;
  }
  finishSpan(active, null, false);
  return result;
}

// ---------------------------------------------------------------------------- generations

/** How long a generation that never ended (a stream nobody read) keeps flush() waiting. */
const OPEN_GENERATION_MS = 300_000;
const OPEN_ROOT_MS = 60_000;

/**
 * A turn, trace or generation is open until it ends; `flush()` waits (bounded) for open ones, and a
 * `withZoroval` flush for those of its own request. Work that never ends must not be waited for
 * ever, so the count is released by a timer too. Returns the release.
 */
function holdOpen(processor: Processor, maxMs: number): () => void {
  processor.rootStarted();
  const scope = getScopeAls()?.getStore();
  if (scope) scope.open += 1;
  let open = true;
  const timer = setTimeout(() => release(), maxMs);
  (timer as { unref?: () => void }).unref?.();
  const release = () => {
    if (!open) return;
    open = false;
    clearTimeout(timer);
    if (scope) scope.open = Math.max(0, scope.open - 1);
    guard("rootEnded", () => processor.rootEnded(), undefined);
  };
  return release;
}

export interface GenerationHandle {
  readonly obs: Observation;
  readonly span: Span;
  /** Run `fn` with this span current, so the provider's own work and nested calls see it. */
  run<T>(fn: () => T): T;
  end(): void;
}

/**
 * Open a generation span (one LLM call) under the current span; null when there is nothing to record:
 * the SDK is off, or a generation is already open here (`wrapOpenAI` and `wrapFetch` together, or
 * `parse()` calling `create()`), which is Python's "no duplicate span" rule.
 *
 * Every generation counts as open work for flush(), like a root: a streamed reply can end after its
 * turn has returned the `Response`. `base` is written first and `request` last, as in Python.
 */
export function startGeneration(
  name: string, base: Record<string, AttrValue>, request: Record<string, AttrValue>,
): GenerationHandle | null {
  const state = getState();
  if (!state) return null;
  const store = currentStore();
  if (store.ignore) return null;
  const parent = store.span;
  if (parent && !parent.ended && parent.attributes[OBS_TYPE] === "generation") return null;
  const attrs: Record<string, AttrValue> = { ...base, [OBS_TYPE]: "generation", ...conversationAttributes(store) };
  if (store.runKind) attrs[RUN_KIND] = store.runKind;
  if (!parent) Object.assign(attrs, rootAttributes(undefined, undefined, store));
  Object.assign(attrs, request);
  const hasScope = Boolean(
    store.conversation ||
    parent ||
    attrs[CONVERSATION_ID] ||
    attrs[GEN_AI_CONVERSATION_ID] ||
    attrs["gen_ai.openai.previous_response_id"],
  );
  if (!state.cfg.captureUngrouped && !hasScope) {
    addCount("skippedUngrouped");
    logOnce(
      "skipped-ungrouped",
      "zoroval: skipped an LLM call outside conversation(), turn(), or trace() because captureUngrouped is false. " +
        "Wrap chat calls in zoroval.conversation(chatId, ...), background runs in zoroval.trace(name, ...), or use zoroval.ignore(fn) to silence explicitly.",
    );
    return null;
  }
  const span = new Span(name, KIND_CLIENT, parent, attrs);
  const obs = new Observation(span, "generation", false, store.conversation?.id ?? null);
  const processor = state.processor;
  const release = holdOpen(processor, OPEN_GENERATION_MS);
  const inner: Store = { ...store, span };
  const scoped = getAls();
  return {
    obs,
    span,
    run: (fn) => (scoped ? scoped.run(inner, fn) : fn()),
    end() {
      try {
        if (span.end()) processor.onEnd(span);
      } catch (error) {
        internalError("generation.end", error);
      } finally {
        release();
      }
    },
  };
}

// ---------------------------------------------------------------------------- public functions

/**
 * Group every turn inside `fn` into one conversation (one Zoroval trace).
 *
 *     zoroval.conversation(chatId, { userId }, () => zoroval.turn({ input }, async (turn) => { ... }))
 *
 * Makes no span itself. Returns what `fn` returns.
 */
export function conversation<T>(id: unknown, fn: () => T): T;
export function conversation<T>(id: unknown, options: ConversationOptions, fn: () => T): T;
export function conversation<T>(id: unknown, a: ConversationOptions | (() => T), b?: () => T): T {
  const fn = (typeof a === "function" ? a : b) as () => T;
  const options = (typeof a === "function" ? {} : a) ?? {};
  const scoped = getAls();
  let store: Store | null = null;
  try {
    const normalized = normalizeConversationId(id);
    if (normalized === null) {
      logOnce("conversation-empty", "zoroval: conversation() got an empty id; turns stay ungrouped.");
    } else if (!scoped) {
      noAlsNotice();
    } else {
      const current = currentStore();
      const scope: ConversationScope = {
        id: normalized,
        userId: normalizeUserId(options.userId) ?? null,
        tags: cleanTags(options.tags),
        metadata: { ...(options.metadata ?? {}) },
      };
      const runKind = normalizeRunKind(options.kind) ?? current.runKind;
      store = { ...current, conversation: scope, runKind };
    }
  } catch (error) {
    internalError("conversation", error);
  }
  return store && scoped ? scoped.run(store, fn) : fn();
}

function splitArgs<O extends object, T>(
  a: unknown, b: unknown,
): { options: O; fn: (obs: Observation) => T } {
  if (typeof a === "function") return { options: {} as O, fn: a as (obs: Observation) => T };
  return { options: ((typeof a === "string" ? { name: a } : a) ?? {}) as O, fn: b as (obs: Observation) => T };
}

/** The root span of one user turn. Use inside conversation(). */
export function turn<T>(fn: (turn: Observation) => T): T;
export function turn<T>(options: TurnOptions, fn: (turn: Observation) => T): T;
export function turn<T>(a: TurnOptions | ((turn: Observation) => T), b?: (turn: Observation) => T): T {
  const { options, fn } = splitArgs<TurnOptions, T>(a, b);
  const { kind: runKind, ...rest } = options;
  return runSpan({ kind: "turn", ...rest, runKind }, fn);
}

/** The root span of one run (agent or batch job). Inside conversation() it acts as a turn. */
export function trace<T>(fn: (trace: Observation) => T): T;
export function trace<T>(nameOrOptions: string | TurnOptions, fn: (trace: Observation) => T): T;
export function trace<T>(a: string | TurnOptions | ((trace: Observation) => T), b?: (trace: Observation) => T): T {
  const { options, fn } = splitArgs<TurnOptions, T>(a, b);
  const { kind: runKind, ...rest } = options;
  return runSpan({ kind: "trace", ...rest, runKind }, fn);
}

/** A custom step. */
export function step<T>(name: string, fn: (step: Observation) => T): T;
export function step<T>(name: string, options: StepOptions, fn: (step: Observation) => T): T;
export function step<T>(name: string, a: StepOptions | ((step: Observation) => T), b?: (step: Observation) => T): T {
  const fn = (typeof a === "function" ? a : b) as (step: Observation) => T;
  const options = (typeof a === "function" ? {} : a) ?? {};
  const type = options.type === "chain" || options.type === "agent" ? options.type : "step";
  return runSpan({ kind: "step", name, input: options.input, metadata: options.metadata, captureInput: options.captureInput, obsType: type }, fn);
}

/**
 * A tool run, linked to the model's tool-call id.
 *
 * The id is `callId` when given; otherwise the one pending call of the same name (and the same
 * arguments, if several) in this trace or conversation. Ambiguous calls stay unlinked.
 */
export function tool<T>(name: string, fn: (tool: Observation) => T): T;
export function tool<T>(name: string, options: ToolOptions, fn: (tool: Observation) => T): T;
export function tool<T>(name: string, a: ToolOptions | ((tool: Observation) => T), b?: (tool: Observation) => T): T {
  const fn = (typeof a === "function" ? a : b) as (tool: Observation) => T;
  const options = (typeof a === "function" ? {} : a) ?? {};
  return runSpan({ kind: "tool", name, ...options }, fn);
}

/**
 * Suppress tracing for every SDK call inside `fn`, including calls inside an active conversation().
 *
 *     await zoroval.ignore(() => openai.chat.completions.create({ ... }));
 *
 * Returns what `fn` returns, and errors pass through unchanged. Without AsyncLocalStorage
 * (for example a Cloudflare Worker missing `nodejs_als`), `fn()` runs unchanged and tracing is not suppressed.
 */
export function ignore<T>(fn: () => T): T {
  const scoped = getAls();
  if (!scoped) {
    logOnce(
      "ignore-no-als",
      "zoroval: ignore() needs AsyncLocalStorage; tracing is not suppressed in this runtime. " +
        "On Cloudflare Workers add the `nodejs_als` compatibility flag.",
    );
    return fn();
  }
  return scoped.run({ ...currentStore(), ignore: true }, fn);
}

type Target = Observation | ConversationScope | null;

function target(): Target {
  const store = currentStore();
  return store.ignore ? null : (store.root ?? store.conversation);
}

/** Set the user id on the current turn or trace, or on the current conversation. */
export function setUser(userId: Id | null | undefined): void {
  guard("setUser", () => {
    const t = target();
    if (t instanceof Observation) t.setUser(userId);
    else if (t) {
      if (userId === null || userId === undefined) t.userId = null;
      else {
        const normalized = normalizeUserId(userId);
        if (normalized !== undefined) t.userId = normalized;
      }
    }
  }, undefined);
}

export function setTags(...tags: (string | string[])[]): void {
  guard("setTags", () => {
    const flat = tags.flat();
    const t = target();
    if (t instanceof Observation) t.setTags(flat);
    else if (t) t.tags = cleanTags([...t.tags, ...flat]);
  }, undefined);
}

export function setMetadata(metadata: Record<string, unknown>): void {
  guard("setMetadata", () => {
    const t = target();
    if (t instanceof Observation) t.setMetadata(metadata);
    else if (t) Object.assign(t.metadata, metadata);
  }, undefined);
}

/** The innermost turn or trace handle, or a no-op handle. */
export function currentObservation(): Observation {
  const store = currentStore();
  return store.ignore ? NOOP() : (store.root ?? NOOP());
}

/** Marks root spans with zoroval.test=true (a real boolean). Used by `zoroval doctor` only. */
export function withTestMode<T>(fn: () => T): T {
  const scoped = getAls();
  return scoped ? scoped.run({ ...currentStore(), test: true }, fn) : fn();
}
