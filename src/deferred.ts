/**
 * Content that is captured now and turned into JSON later, when the span is sent.
 *
 * A model call only pays for `snapshot()`: a copy of the arrays and objects that shares the strings in
 * them, so its cost follows the number of messages, not their size. Building the messages, redaction,
 * JSON and the size cap run in `finishContent()`, after the call: on Node from the export timer, on
 * Workers and Edge inside `flush()`. JavaScript has one thread, so on Node that work is done in short slices.
 */

import type { Config } from "./config.js";
import type { Captured } from "./json.js";
import { RUNTIME, nowMs } from "./runtime.js";
import type { AttrValue, Span } from "./span.js";
import { internalError } from "./util.js";

const REDACTED = "zoroval.redacted";
const TRUNCATED = "zoroval.truncated_bytes";

const MAX_DEPTH = 100;
const SLICE_MS = 2;

/** What stands in for a long inline image, audio clip or file. The mappers turn it into their placeholder. */
const MEDIA = "data:[omitted]";
const MIN_MEDIA = 256;

const BASE64 = /^(?:data:[^,]{0,200};base64,)?[A-Za-z0-9+/=_\-\r\n]{128}/;

/**
 * Is this inline media, in one of the places where a provider request holds it? `holder` is the object
 * with `key`, and `parent` the key that object sits under.
 */
function isMedia(key: string, value: string, holder: Record<string, unknown>, parent: string): boolean {
  if (value.length < MIN_MEDIA) return false;
  let place = false;
  if (key === "data") place = holder.type === "base64" || parent === "input_audio";
  else if (key === "file_data") place = parent === "file" || holder.type === "input_file";
  else if (key === "result") place = holder.type === "image_generation_call";
  else if (key === "url" || key === "image_url") place = value.startsWith("data:");
  return place && BASE64.test(value);
}

/** What the model gave a tool is the app's data, whatever its fields are called. */
const isToolInput = (key: string, holder: Record<string, unknown>): boolean =>
  key === "arguments" || (key === "input" && String(holder.type).endsWith("tool_use"));

/**
 * A copy the app cannot change, and about how many characters it holds. Throws for anything but plain
 * data. `request`: inline media, which is never recorded, is left out, so it is not kept in memory.
 */
export function snapshot(value: unknown, request = false): [unknown, number] {
  let size = 0;
  const path: object[] = [];
  const copy = (item: unknown, media: boolean, parent = ""): unknown => {
    if (typeof item === "string") {
      size += item.length;
      return item;
    }
    size += 8;
    if (item === null || typeof item !== "object") return item;
    const proto = Object.getPrototypeOf(item);
    const list = Array.isArray(item);
    if (path.length > MAX_DEPTH || path.includes(item) || (!list && proto && proto !== Object.prototype) || Object.hasOwn(item, "__proto__")) {
      throw new TypeError("not plain data");
    }
    path.push(item);
    let out: unknown;
    if (list) out = item.map((one) => copy(one, media));
    else {
      const from = item as Record<string, unknown>;
      const to: Record<string, unknown> = {};
      for (const key of Object.keys(from)) {
        size += 8;
        const one = from[key];
        if (typeof one === "string") to[key] = copy(media && isMedia(key, one, from, parent) ? MEDIA : one, media);
        else to[key] = copy(one, media && !isToolInput(key, from), key);
      }
      out = to;
    }
    path.pop();
    return out;
  };
  return [copy(value, request), size];
}

const BASE64_JSON = /^(?:data:[^",]{0,200};base64,)?(?:[A-Za-z0-9+=_-]|\\?\/|\\[rn]){128}/;
const AUDIO = /"input_audio"\s*:\s*\{(?:\s*"format"\s*:\s*"[^"]*"\s*,)?\s*"data"\s*:\s*"$/;

/** The same for a request that is still JSON text. Text inside messages is never touched: its quotes are escaped. */
export function withoutMedia(text: string): string {
  // Any field that can hold media comes with one of these. A search is fast when its first character is rare.
  if (![";base64,", '_audio"', '_generation_call"'].some((sign) => text.includes(sign))) return text;
  if (/"arguments"\s*:\s*[{[]/.test(text)) return text; // tool input that is not text: leave it alone
  const field = /"(url|image_url|file_data|data|result)"\s*:\s*"/g;
  const parts: string[] = [];
  let from = 0;
  for (let found; (found = field.exec(text)); ) {
    const start = field.lastIndex;
    const end = text.indexOf('"', start); // base64 and data URLs hold no quotes
    if (end < 0) break;
    const before = found[1] === "data" ? text.slice(Math.max(0, start - 200), start) : "";
    if (end - start >= MIN_MEDIA && (found[1] !== "data" || AUDIO.test(before)) && BASE64_JSON.test(text.slice(start, start + 512))) {
      parts.push(text.slice(from, start), MEDIA);
      from = end;
    }
    field.lastIndex = end;
  }
  return from ? [...parts, text.slice(from)].join("") : text;
}

type Breathe = () => Promise<void> | undefined;

let since = 0;

/**
 * Lets other work run when the current slice is used up. Undefined: carry on. Not on Workers and Edge: the
 * clock stands still there while code runs, and the work is already after the response.
 */
const breathe: Breathe = () => {
  if (!RUNTIME.background || nowMs() - since < SLICE_MS) return undefined;
  return new Promise((resolve) => {
    (globalThis.setImmediate ?? setTimeout)(() => {
      since = nowMs();
      resolve();
    });
  });
};

/** Turns a raw value into what is sent. With `breathe` it may work in slices and return a promise. */
export type FieldCapture = (value: unknown, cfg: Config, breathe?: Breathe) => Captured | Promise<Captured>;

/**
 * False when content must be captured during the call: the app's own redact function may read state of
 * the request, and run later it could see other state and let raw text through.
 */
export const deferrable = (cfg: Config): boolean => !cfg.redactMode?.includes("function");

/** The content of one span that is still to be processed. */
export class Deferred {
  fields = new Map<string, () => ReturnType<FieldCapture>>();
  size = 0; // about how many characters are waiting
  /** Reads the request, when that was left for later. False: it was not a model call, drop the span. */
  prepare: (() => boolean) | null = null;

  constructor(readonly cfg: Config) {}

  set(key: string, [value, size]: [unknown, number], capture: FieldCapture): void {
    this.size += size;
    this.fields.set(key, () => capture(value, this.cfg, breathe));
  }
}

/** Put a span's content on it, once. False: the span is not to be sent. */
export async function finishContent(span: Span): Promise<boolean> {
  const work = span.deferred;
  span.deferred = null;
  try {
    if (work?.prepare && !work.prepare()) return false;
    for (const [key, capture] of work?.fields ?? []) {
      try {
        mergeCaptured(span.attributes, key, await capture());
      } catch (error) {
        internalError("deferred", error); // the field is left out, never sent raw
      }
      await breathe();
    }
    return true;
  } catch (error) {
    internalError("deferred", error);
    return false;
  }
}

export function mergeCaptured(attributes: Record<string, AttrValue>, key: string, captured: Captured): void {
  if (captured.text !== null) attributes[key] = captured.text;
  if (captured.redacted) attributes[REDACTED] = true;
  if (captured.truncatedBytes) {
    attributes[TRUNCATED] = ((attributes[TRUNCATED] as number | undefined) ?? 0) + captured.truncatedBytes;
  }
}
