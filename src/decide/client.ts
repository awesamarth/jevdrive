import { TypeSafeClient } from "@typesafe-ai/sdk";

/**
 * Workaround for @typesafe-ai/sdk 0.7.0 on Bun: the SDK's bufferResponse() takes and releases a
 * reader on the original response body. Node keeps that body readable; Bun marks it used, so the
 * later res.text() throws ERR_BODY_ALREADY_USED. We buffer the body ourselves and hide `body` so
 * the SDK never locks it. Timeouts still apply: the abort signal is passed through to fetch.
 */
const bunSafeFetch: typeof fetch = Object.assign(
  async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const res = await fetch(input, init);
    const bytes = await res.arrayBuffer();
    const buffered = new Response(bytes, { status: res.status, statusText: res.statusText, headers: res.headers });
    Object.defineProperty(buffered, "body", { get: () => null });
    return buffered;
  },
  { preconnect: fetch.preconnect },
);

export function createTypeSafeClient(opts: { images?: boolean; apiKey?: string } = {}): TypeSafeClient {
  const apiKey = opts.apiKey ?? process.env.TYPESAFE_API_KEY;
  if (!apiKey) throw new Error("No TypeSafe API key. Get one at https://typesafe.ai, then run `jevdrive setup` (or set TYPESAFE_API_KEY).");
  return new TypeSafeClient({
    apiKey,
    fetch: bunSafeFetch,
    ...(opts.images ? { defaultHeaders: { "TypeSafe-Danger-Zone-Images": "true" } } : {}),
  });
}
