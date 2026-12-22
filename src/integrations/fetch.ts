/**
 * `wrapFetch`: a `fetch` that traces calls to the OpenAI API and passes everything else through
 * untouched. For apps that call OpenAI with plain `fetch` (Cloudflare Workers, Edge routes), where
 * the `openai` package is not used. Same span as `wrapOpenAI` (openai.ts): the request body is read
 * as the keyword arguments Python sees, the response as the result object.
 *
 * New in the TypeScript SDK (Python has no equivalent; it patches `httpx`):
 * - The request body is read without consuming it: a string or bytes body as is, a `Request` body from
 *   a `clone()`. It is parsed when the span is sent, not before the request.
 * - A response is read from `response.clone()` (a `tee()` of the body), so the app's body is never
 *   slowed or consumed, and the original `Response` is returned. The app cancelling its own half of
 *   a stream does not stop our half: it reads on until the provider ends the stream.
 * - A request the app cannot be told apart from (not POST, a URL that is not an OpenAI chat or
 *   responses endpoint, a body that is not JSON) is passed straight to `fetch`, same call, same result.
 * - An HTTP error response (4xx, 5xx) is recorded as the error the `openai` package throws for that status
 *   (`RateLimitError`, `429 <provider message>`): ERROR status, `error.type` and an `exception` event.
 * - If a generation span is already open (`wrapOpenAI` over the same call), no second span is made.
 */

import { nowMs } from "../runtime.js";
import { getState, tracingOff } from "../state.js";
import { FETCH_INNER, internalError, untracedFetch } from "../util.js";
import { Generation, get } from "./common.js";
import type { Json } from "./common.js";
import { finishResult, providerOfHost, startCallFromText, streamState } from "./openai.js";
import type { Api, Endpoint } from "./openai.js";

export interface WrapFetchOptions {
  /** API base URLs to trace besides `https://api.openai.com/v1` (OpenAI-compatible gateways, Azure). */
  baseURLs?: string[];
}

type FetchFn = typeof fetch;

interface Match {
  api: Api;
  endpoint: Endpoint;
}

function parseBases(options: WrapFetchOptions): URL[] {
  const bases: URL[] = [];
  for (const text of ["https://api.openai.com/v1", ...(options.baseURLs ?? [])]) {
    try {
      bases.push(new URL(text));
    } catch {
      /* a bad base URL is ignored */
    }
  }
  return bases;
}

function match(url: URL, bases: URL[]): Match | null {
  for (const base of bases) {
    if (url.origin !== base.origin) continue;
    const prefix = base.pathname.replace(/\/+$/, "");
    if (!url.pathname.startsWith(prefix)) continue;
    const rest = url.pathname.slice(prefix.length).replace(/\/+$/, "");
    const api: Api | null = rest === "/chat/completions" ? "chat" : rest === "/responses" ? "responses" : null;
    if (!api) continue;
    const provider = providerOfHost(url.hostname);
    return { api, endpoint: { api, provider, host: url.hostname, ...(url.port ? { port: Number(url.port) } : {}) } };
  }
  return null;
}

function requestUrl(input: unknown): URL | null {
  try {
    if (typeof input === "string") return new URL(input);
    if (input instanceof URL) return input;
    const url = (input as { url?: unknown } | null)?.url;
    return typeof url === "string" ? new URL(url) : null;
  } catch {
    return null;
  }
}

function methodOf(input: unknown, init: RequestInit | undefined): string {
  return String(init?.method ?? (input as { method?: unknown } | null)?.method ?? "GET").toUpperCase();
}

async function readBody(input: unknown, init: RequestInit | undefined): Promise<string | undefined> {
  const body = init?.body as unknown;
  let text: string | undefined;
  if (typeof body === "string") text = body;
  else if (body instanceof ArrayBuffer) text = new TextDecoder().decode(body);
  else if (ArrayBuffer.isView(body)) text = new TextDecoder().decode(body as ArrayBufferView);
  else if ((body === undefined || body === null) && typeof Request !== "undefined" && input instanceof Request) {
    text = await input.clone().text();
  }
  return text;
}

/** Read server-sent events from a body, calling `onEvent` with each JSON payload. */
async function readEvents(body: ReadableStream<Uint8Array>, gen: Generation, onEvent: (event: Json) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const dispatch = (block: string) => {
    const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data || data === "[DONE]") return;
    let event: Json;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    onEvent(event);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    gen.working(); // counted per chunk: the app reads its half of the stream at the same time
    buffer += decoder.decode(value, { stream: true });
    for (let at = buffer.search(/\r?\n\r?\n/); at >= 0; at = buffer.search(/\r?\n\r?\n/)) {
      dispatch(buffer.slice(0, at));
      buffer = buffer.slice(at).replace(/^\r?\n\r?\n/, "");
    }
    gen.idle();
  }
  buffer += decoder.decode();
  if (buffer.trim()) dispatch(buffer);
}

/** The openai package's error class for an HTTP status. */
function errorClass(status: number): string {
  const named: Record<number, string> = {
    400: "BadRequestError", 401: "AuthenticationError", 403: "PermissionDeniedError", 404: "NotFoundError", 409: "ConflictError",
    422: "UnprocessableEntityError", 429: "RateLimitError",
  };
  return named[status] ?? (status >= 500 ? "InternalServerError" : "APIError");
}

// No stack: it would only show the SDK's own frames.
const apiError = (name: string, message: string): Error => Object.assign(new Error(message), { name, stack: "" });

/** Read our copy of the response and finish the span. Never rejects; throws only when the body cannot be copied. */
function observeResponse(response: Response, gen: Generation, api: Api, signal?: AbortSignal | null): Promise<void> {
  const copy = response.clone();
  const stream = response.ok && (response.headers.get("content-type") ?? "").includes("text/event-stream") && Boolean(copy.body);
  return (async () => {
    try {
      if (!response.ok) {
        let message = "";
        try {
          message = String(get(get(JSON.parse(await copy.text()), "error"), "message") ?? "");
        } catch {
          /* not JSON: the status alone */
        }
        // The error the openai package would have thrown for this status, so both wrappers record the same.
        gen.fail(apiError(errorClass(response.status), `${response.status} ${message}`.trim()));
      } else if (stream) {
        const state = streamState(gen, api);
        let failure: unknown;
        try {
          await readEvents(copy.body!, gen, (event) => {
            gen.markFirstChunk();
            try {
              state.observe(event);
            } catch (error) {
              internalError("fetch.observe", error);
            }
            const error = api === "chat" ? get(event, "error") : null;
            if (error) failure = apiError("APIError", String(get(error, "message") ?? "stream error"));
          });
        } catch (error) {
          // The app aborted the request: that is not a provider failure. (Node 18 rejects our half of the
          // tee with a plain object, not an AbortError, so the app's own signal is the thing to look at.)
          failure = signal?.aborted ? Object.assign(new Error("aborted"), { name: "AbortError" }) : error;
        }
        state.finish(failure);
      } else {
        finishResult(gen, api, await copy.json());
      }
    } catch (error) {
      internalError("fetch.observe", error);
      gen.finish();
    }
  })();
}

/**
 * A `fetch` that traces calls to the OpenAI API (chat completions and responses, streaming or not).
 *
 *     const tracedFetch = zoroval.wrapFetch();
 *     const reply = await tracedFetch("https://api.openai.com/v1/chat/completions", { method: "POST", ... });
 *
 * With no argument it wraps the global `fetch` as it is now, so `globalThis.fetch = zoroval.wrapFetch()`
 * works. After init() has left tracing off, it returns the `fetch` it was given.
 */
export function wrapFetch(fetchFn?: FetchFn, options: WrapFetchOptions = {}): FetchFn {
  const inner = fetchFn ?? globalThis.fetch;
  if (tracingOff() || typeof inner !== "function") return inner;
  const base: FetchFn = (input, init) => inner.call(globalThis, input, init);
  const bases = parseBases(options);
  const zorovalFetch = function zorovalFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (!getState() || methodOf(input, init) !== "POST") return base(input, init);
    const url = requestUrl(input);
    const hit = url && match(url, bases);
    if (!hit) return base(input, init);
    return traced(base, hit, input, init);
  };
  Object.defineProperty(zorovalFetch, FETCH_INNER, { value: untracedFetch(inner) });
  return zorovalFetch;
}

async function traced(base: FetchFn, hit: Match, input: RequestInfo | URL, init: RequestInit | undefined): Promise<Response> {
  const begun = nowMs();
  let gen: Generation | undefined;
  try {
    const body = await readBody(input, init);
    if (body !== undefined) gen = startCallFromText(hit.endpoint, body) ?? undefined;
  } catch {
    /* an unreadable body is not traced */
  }
  if (!gen || !gen.active) return base(input, init);
  let response: Response;
  try {
    gen.working(begun);
    const sent = gen.run(() => base(input, init));
    gen.idle();
    response = await sent;
    gen.working();
  } catch (error) {
    gen.working();
    gen.fail(error);
    throw error;
  }
  try {
    // Our copy is read in the background; the app has its response at once. The open generation keeps
    // flush() waiting for it, and a tool that runs before its call is known here is linked when it is.
    const signal = init?.signal ?? (typeof Request !== "undefined" && input instanceof Request ? input.signal : undefined);
    gen.expectCalls(true);
    void observeResponse(response, gen, hit.api, signal);
  } catch (error) {
    internalError("fetch.clone", error);
    gen.finish();
  }
  gen.idle();
  return response;
}
