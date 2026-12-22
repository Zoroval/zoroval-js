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

/** A copy the app cannot change, and about how many characters it holds. Throws for anything but plain data. */
export function snapshot(value: unknown): [unknown, number] {
  let size = 0;
  const copy = (item: unknown, depth: number): unknown => {
    if (typeof item === "string") {
      size += item.length;
      return item;
    }
    if (item === null || typeof item !== "object") {
      size += 8;
      return item;
    }
    if (depth > MAX_DEPTH) throw new TypeError("not plain data");
    if (Array.isArray(item)) return item.map((one) => copy(one, depth + 1));
    const proto = Object.getPrototypeOf(item);
    if ((proto && proto !== Object.prototype) || Object.hasOwn(item, "__proto__")) throw new TypeError("not plain data");
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(item)) {
      size += 8;
      out[key] = copy((item as Record<string, unknown>)[key], depth + 1);
    }
    return out;
  };
  return [copy(value, 0), size];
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

type Run = <T>(fn: () => T) => T;

/**
 * Null when content must be captured during the call: the app's own redact function may read its
 * AsyncLocalStorage, and only Node can run it later in the same context.
 */
export function deferral(cfg: Config): Run | null {
  if (!cfg.redactMode?.includes("function")) return (fn) => fn();
  return (RUNTIME.background && (RUNTIME.als as { snapshot?: () => Run } | undefined)?.snapshot?.()) || null;
}

/** The content of one span that is still to be processed. */
export class Deferred {
  fields = new Map<string, () => ReturnType<FieldCapture>>();
  size = 0; // about how many characters are waiting
  /** Reads the request, when that was left for later. False: it was not a model call, drop the span. */
  prepare: (() => boolean) | null = null;

  constructor(readonly cfg: Config) {}

  set(key: string, [value, size]: [unknown, number], capture: FieldCapture, run: Run): void {
    this.size += size;
    this.fields.set(key, () => run(() => capture(value, this.cfg, breathe)));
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
