// The voice session's "brain": any chat model, streamed, so each finished line can be acted on at once.
//
// Providers:
//   openai     Responses API. Auth: an API key, or the user's ChatGPT plan (Sign in with ChatGPT, see signin.ts).
//   compatible Any OpenAI-compatible /chat/completions endpoint (OpenRouter, Gemini, Groq, Ollama, LM Studio, ...).
//   anthropic  Messages API with an API key.
// Config: ~/.jevdrive/config.json `voice.brain` (see BrainConfig); env JEVDRIVE_BRAIN_* overrides.
import { execFileSync } from "node:child_process";
import { readConfig } from "../config";
import { chatgptToken } from "./signin";
import { keychainGet } from "./keychain";

export interface BrainConfig {
  provider?: "openai" | "compatible" | "anthropic";
  model?: string;
  /** compatible: e.g. https://openrouter.ai/api/v1 ; openai/anthropic: override the default endpoint. */
  base_url?: string;
  api_key?: string;
  /** A shell command that prints the key (password managers, `pi auth print-bearer-token ...`). */
  api_key_cmd?: string;
  /** The name of a key saved in the macOS Keychain with `jevdrive voice key <name>` (see keychain.ts). */
  keychain?: string;
  /** openai: reasoning effort (default "low": fastest that every OpenAI model accepts). compatible: sent as
   * OpenRouter's `reasoning.effort` only when set. */
  effort?: string;
  /** compatible: extra request fields (OpenRouter `provider` routing, ...). */
  extra?: Record<string, unknown>;
}

/** PNG or JPEG, from the base64 data's first bytes. */
function mimeOf(b64: string): "image/png" | "image/jpeg" {
  return b64.startsWith("/9j/") ? "image/jpeg" : "image/png";
}

/** A conversation turn. The last one is the user's. `images`: base64 PNG or JPEG (a screenshot the brain asked for). */
export interface Turn { role: "user" | "assistant"; text: string; images?: string[] }

export interface Brain {
  readonly label: string;
  /** Who this brain is, for the model itself: model, API, effort, who pays. */
  about(): Promise<string>;
  /** Stream one reply; `onText` gets each delta. Resolves with the whole text. */
  stream(system: string, input: string | Turn[], onText: (delta: string) => void, signal?: AbortSignal): Promise<string>;
  /** The user pressed the key: if this brain has been idle for a while, a tiny request with the system
   * prompt wakes it before the real one (never awaited). */
  warm(system: string): void;
}

/** Idle longer than this: warm up at the next key press. Ollama unloads a model and Anthropic's prompt
 * cache expires after 5 min; ChatGPT-plan terra was 4.9 s cold after 30 min, 1.3 s after a warm-up. */
const WARM_AFTER_MS = 4 * 60_000;
/** A warm-up is cut off after this (one streamed for 173 s on OpenRouter Helium, Dec 20). */
const WARM_TIMEOUT_MS = 15_000;
/** Output cap for a warm-up (OpenAI's minimum is 16). */
const WARM_TOKENS = 16;

const turns = (input: string | Turn[]): Turn[] => typeof input === "string" ? [{ role: "user", text: input }] : input;

export function brainConfig(): BrainConfig {
  const c: BrainConfig = { ...((readConfig() as any).voice?.brain ?? {}) };
  const env = process.env;
  if (env.JEVDRIVE_BRAIN_PROVIDER) c.provider = env.JEVDRIVE_BRAIN_PROVIDER as BrainConfig["provider"];
  if (env.JEVDRIVE_BRAIN_MODEL) c.model = env.JEVDRIVE_BRAIN_MODEL;
  if (env.JEVDRIVE_BRAIN_BASE_URL) c.base_url = env.JEVDRIVE_BRAIN_BASE_URL;
  if (env.JEVDRIVE_BRAIN_API_KEY) c.api_key = env.JEVDRIVE_BRAIN_API_KEY;
  if (env.JEVDRIVE_BRAIN_API_KEY_CMD) c.api_key_cmd = env.JEVDRIVE_BRAIN_API_KEY_CMD;
  if (env.JEVDRIVE_BRAIN_EFFORT) c.effort = env.JEVDRIVE_BRAIN_EFFORT;
  return c;
}

const DEFAULT_MODEL = { openai: "gpt-6.1-terra", compatible: "", anthropic: "claude-haiku-5-5" } as const;

/** Where this config's key comes from, in order: the key itself, a command, the Keychain, the environment,
 * the ChatGPT sign-in (OpenAI only). Local servers need none. */
export function keySource(c: BrainConfig): () => Promise<string> {
  const provider = c.provider ?? "openai";
  // A key command is re-run when its key may have expired (OAuth tokens last about an hour).
  let cached: { key: string; at: number } | undefined;
  return async (): Promise<string> => {
    if (c.api_key) return c.api_key;
    if (c.api_key_cmd) {
      if (cached && Date.now() - cached.at < 10 * 60_000) return cached.key;
      const k = execFileSync("/bin/sh", ["-c", c.api_key_cmd], { encoding: "utf8", timeout: 20_000 }).trim();
      if (!k) throw new Error("voice brain: api_key_cmd printed nothing");
      cached = { key: k, at: Date.now() };
      return k;
    }
    if (c.keychain) {
      if (cached && Date.now() - cached.at < 10 * 60_000) return cached.key;
      const k = await keychainGet(c.keychain);
      if (k) { cached = { key: k, at: Date.now() }; return k; }
      if (provider !== "compatible") throw new Error(`voice brain: no ${c.keychain} key saved; add it in ultraclicky or with \`jevdrive voice key ${c.keychain}\``);
      return "";
    }
    if (provider === "openai") {
      if (process.env.OPENAI_API_KEY) return process.env.OPENAI_API_KEY;
      const t = await chatgptToken();
      if (t) return t;
      throw new Error("voice brain: sign in with ChatGPT (`jevdrive voice login`) or set an API key");
    }
    if (provider === "anthropic" && process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY;
    if (provider === "compatible") return ""; // local servers (Ollama) need none
    throw new Error(`voice brain: no API key for ${provider}`);
  };
}

export function makeBrain(c: BrainConfig = brainConfig()): Brain {
  const provider = c.provider ?? "openai";
  const model = c.model || DEFAULT_MODEL[provider];
  if (!model) throw new Error(`voice brain: set a model for provider "${provider}"`);
  const key = keySource(c);
  const label = `${provider}/${model}`;
  const about = async () => {
    const api = { openai: "OpenAI Responses API", compatible: `an OpenAI-compatible API at ${c.base_url}`, anthropic: "Anthropic Messages API" }[provider];
    let paid = "";
    try {
      const k = await key();
      // ChatGPT sign-in tokens are JWTs; platform keys start with sk-.
      paid = k.startsWith("eyJ") ? ", on the user's ChatGPT plan (Sign in with ChatGPT)" : k ? ", with the user's API key" : "";
    } catch {}
    return `${model} via the ${api}${provider === "openai" ? `, reasoning effort ${c.effort ?? "low"}` : ""}${paid}`;
  };
  const call = provider === "anthropic" ? anthropic : provider === "compatible" ? compatible : openai;
  let lastUse = 0;
  const stream: Brain["stream"] = (s, u, on, sig) => { lastUse = Date.now(); return call(c, model, key, s, turns(u), on, sig); };
  const warm = (s: string) => {
    if (Date.now() - lastUse < WARM_AFTER_MS) return;
    lastUse = Date.now(); // once per idle stretch, however often the key is pressed
    void call(c, model, key, s, [{ role: "user", text: "Warm-up request: reply with nothing." }], () => {}, AbortSignal.timeout(WARM_TIMEOUT_MS), WARM_TOKENS).catch(() => {});
  };
  return { label, about, stream, warm };
}

type Key = () => Promise<string>;

/** Server-sent events: calls `onEvent` with each `data:` payload. */
async function sse(res: Response, onEvent: (data: string) => void): Promise<void> {
  if (!res.ok || !res.body) throw new Error(`voice brain: HTTP ${res.status}: ${(await res.text()).slice(0, 400)}`);
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (line.startsWith("data:")) onEvent(line.slice(5).trimStart());
    }
  }
}

async function openai(c: BrainConfig, model: string, key: Key, system: string, input: Turn[], on: (d: string) => void, signal?: AbortSignal, maxTokens?: number) {
  let out = "";
  let failed: string | undefined;
  const res = await fetch(`${c.base_url ?? "https://api.openai.com/v1"}/responses`, {
    method: "POST",
    signal,
    redirect: "error",
    headers: { authorization: `Bearer ${await key()}`, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      instructions: system,
      input: input.map((t) => ({ role: t.role, content: [
        { type: t.role === "user" ? "input_text" : "output_text", text: t.text },
        ...(t.role === "user" ? (t.images ?? []).map((b64) => ({ type: "input_image", image_url: `data:${mimeOf(b64)};base64,${b64}` })) : []),
      ] })),
      stream: true,
      store: false,
      reasoning: { effort: c.effort ?? "low" },
      ...(maxTokens ? { max_output_tokens: maxTokens } : {}),
    }),
  });
  await sse(res, (data) => {
    if (data === "[DONE]") return;
    const ev = JSON.parse(data);
    if (ev.type === "response.output_text.delta") { out += ev.delta; on(ev.delta); }
    else if (ev.type === "error" || ev.type === "response.failed") failed = JSON.stringify(ev.error ?? ev.response?.error ?? ev).slice(0, 400);
  });
  if (failed && !out) throw new Error(`voice brain: ${failed}`);
  return out;
}

async function compatible(c: BrainConfig, model: string, key: Key, system: string, input: Turn[], on: (d: string) => void, signal?: AbortSignal, maxTokens?: number) {
  if (!c.base_url) throw new Error("voice brain: provider \"compatible\" needs base_url");
  const k = await key();
  let out = "";
  const res = await fetch(`${c.base_url.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    signal,
    redirect: "error",
    headers: { ...(k ? { authorization: `Bearer ${k}` } : {}), "content-type": "application/json" },
    body: JSON.stringify({
      model, stream: true, temperature: 0,
      messages: [{ role: "system", content: system }, ...input.map((t) => ({
        role: t.role,
        content: t.images?.length && t.role === "user"
          ? [{ type: "text", text: t.text }, ...t.images.map((b64) => ({ type: "image_url", image_url: { url: `data:${mimeOf(b64)};base64,${b64}` } }))]
          : t.text,
      }))],
      ...(c.effort ? { reasoning: { effort: c.effort } } : {}),
      ...c.extra,
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
    }),
  });
  await sse(res, (data) => {
    if (data === "[DONE]") return;
    const d = JSON.parse(data).choices?.[0]?.delta?.content;
    if (d) { out += d; on(d); }
  });
  return out;
}

async function anthropic(c: BrainConfig, model: string, key: Key, system: string, input: Turn[], on: (d: string) => void, signal?: AbortSignal, maxTokens?: number) {
  let out = "";
  const res = await fetch(`${c.base_url ?? "https://api.anthropic.com"}/v1/messages`, {
    method: "POST",
    signal,
    redirect: "error",
    headers: { "x-api-key": await key(), "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model, max_tokens: maxTokens ?? 1024, stream: true, temperature: 0,
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      messages: input.map((t) => ({
        role: t.role,
        content: t.images?.length && t.role === "user"
          ? [...t.images.map((b64) => ({ type: "image", source: { type: "base64", media_type: mimeOf(b64), data: b64 } })), { type: "text", text: t.text }]
          : t.text,
      })),
    }),
  });
  await sse(res, (data) => {
    const ev = JSON.parse(data);
    if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") { out += ev.delta.text; on(ev.delta.text); }
  });
  return out;
}
