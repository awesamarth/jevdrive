// Choosing the voice brain: which kind of account pays for it, which model, and the list of models each
// provider offers (fetched from the provider, once per engine start). Used by `jevdrive voice` messages
// (brain_get, brain_set, models, key_set) and the `jevdrive voice use|models|key` commands.
//
// Kinds: chatgpt (Sign in with ChatGPT: the user's plan), openai / anthropic / openrouter (an API key in
// the Keychain), custom (any OpenAI-compatible server: Ollama, LM Studio, Groq, Gemini; key optional).
// Which one is in use (provider, model, effort) is in ~/.ultraclicky/settings.json (self.ts). How each kind is
// reached (address, key command, last model) is kept in ~/.jevdrive/config.json under voice.brains, so
// switching back restores it.
import { readConfig, writeConfig } from "../config";
import { DEFAULT_MODEL, keySource, makeBrain, type BrainConfig } from "./brain";
import { keychainHas } from "./keychain";
import { signedInAs } from "./signin";
import { readSettings, writeSettings, type Settings } from "./self";

export const KINDS = ["chatgpt", "openai", "anthropic", "openrouter", "custom"] as const;
export type Kind = (typeof KINDS)[number];
export const KEY_KINDS = ["openai", "anthropic", "openrouter", "custom"] as const;

const OPENROUTER = "https://openrouter.ai/api/v1";

export interface ModelInfo { id: string; name: string; image?: boolean }

export function isKind(k: unknown): k is Kind {
  return typeof k === "string" && (KINDS as readonly string[]).includes(k);
}

export function kindOf(c: BrainConfig): Kind {
  const provider = c.provider ?? "openai";
  if (provider === "anthropic") return "anthropic";
  if (provider === "compatible") return /^https?:\/\/([^/]*\.)?openrouter\.ai(\/|$)/.test(c.base_url ?? "") ? "openrouter" : "custom";
  return c.keychain === "openai" || c.api_key?.startsWith("sk-") ? "openai" : "chatgpt";
}

function fresh(kind: Kind, baseUrl?: string): BrainConfig {
  switch (kind) {
    case "chatgpt": return { provider: "openai", effort: "low" };
    case "openai": return { provider: "openai", keychain: "openai", effort: "low" };
    case "anthropic": return { provider: "anthropic", keychain: "anthropic" };
    case "openrouter": return { provider: "compatible", base_url: OPENROUTER, keychain: "openrouter", effort: "low", extra: { provider: { sort: "latency" } } };
    case "custom": return { provider: "compatible", base_url: baseUrl, keychain: "custom" };
  }
}

function rawBrain(): { cfg: any; current: BrainConfig } {
  const cfg: any = readConfig();
  return { cfg, current: cfg.voice?.brain ?? {} };
}

/** The config a kind would use: the one last used for it, else a new one. */
function configFor(kind: Kind, baseUrl?: string): BrainConfig {
  const { cfg, current } = rawBrain();
  const saved: BrainConfig | undefined = cfg.voice?.brains?.[kind] ?? ((current.provider || current.model) && kindOf(current) === kind ? current : undefined);
  const c = { ...(saved ?? fresh(kind, baseUrl)) };
  if (kind === "custom" && baseUrl) c.base_url = baseUrl;
  return c;
}

function checkBaseUrl(u: string | undefined): string {
  try {
    const url = new URL(u ?? "");
    if (url.protocol === "http:" || url.protocol === "https:") return url.toString().replace(/\/$/, "");
  } catch {}
  throw new Error("enter the server's address, like http://127.0.0.1:11434/v1");
}

/** OpenAI-style effort is sent only where it is known to be understood (a custom server may refuse the field). */
const TAKES_EFFORT = (k: Kind) => k === "chatgpt" || k === "openai" || k === "openrouter";

/** The provider and model in use: settings.json, else what config.json had before that file existed. */
export function inUse(s: Partial<Settings> = readSettings().settings): { kind: Kind; config: BrainConfig } {
  const kind = s.provider ?? kindOf(rawBrain().current);
  const config = configFor(kind);
  if (s.model) config.model = s.model;
  if (s.effort && TAKES_EFFORT(kind)) config.effort = s.effort;
  // Only on the plan: with an API key it costs more per call, which is the user's to choose (config.json).
  if (kind === "chatgpt" && s.fast !== false) config.service_tier = "priority";
  return { kind, config };
}

export function brainConfig(): BrainConfig {
  const c = inUse().config;
  const env = process.env;
  if (env.JEVDRIVE_BRAIN_PROVIDER) c.provider = env.JEVDRIVE_BRAIN_PROVIDER as BrainConfig["provider"];
  if (env.JEVDRIVE_BRAIN_MODEL) c.model = env.JEVDRIVE_BRAIN_MODEL;
  if (env.JEVDRIVE_BRAIN_BASE_URL) c.base_url = env.JEVDRIVE_BRAIN_BASE_URL;
  if (env.JEVDRIVE_BRAIN_API_KEY) c.api_key = env.JEVDRIVE_BRAIN_API_KEY;
  if (env.JEVDRIVE_BRAIN_API_KEY_CMD) c.api_key_cmd = env.JEVDRIVE_BRAIN_API_KEY_CMD;
  if (env.JEVDRIVE_BRAIN_EFFORT) c.effort = env.JEVDRIVE_BRAIN_EFFORT;
  return c;
}

/** Does the model with these settings answer? Throws with the reason when it doesn't. */
export async function tryBrain(s: Partial<Settings>): Promise<void> {
  const brain = makeBrain(inUse(s).config);
  const signal = AbortSignal.timeout(15_000);
  await brain.stream("Answer with one word.", "Say ready.", () => {}, signal)
    .catch((e) => { throw signal.aborted ? new Error("it didn't answer within 15 seconds") : e; });
}

/** Model ids of every provider with a login or key here, and the providers without one. */
export async function reachableModels(): Promise<{ models: Record<string, string[]>; info: Record<string, ModelInfo[]>; missing: string[] }> {
  const state = await brainState();
  const has = (k: Kind) => k === "chatgpt" ? !!state.chatgpt || state.kind === "chatgpt" : k === "custom" ? !!state.custom_base_url : state.keys[k] || state.kind === k;
  const info: Record<string, ModelInfo[]> = {};
  await Promise.all(KINDS.filter(has).map(async (k) => { info[k] = await listModels(k).catch(() => []); }));
  return { info, models: Object.fromEntries(Object.entries(info).map(([k, v]) => [k, v.map((m) => m.id)])), missing: KINDS.filter((k) => !has(k)) };
}

/** Switch the brain. Returns the config now in use. */
export function setBrain(kind: Kind, model: string, baseUrl?: string): BrainConfig {
  if (!isKind(kind)) throw new Error(`unknown kind: ${kind}`);
  if (typeof model !== "string" || !model.trim() || model.length > 200) throw new Error("choose a model");
  if (kind === "custom") baseUrl = checkBaseUrl(baseUrl ?? configFor("custom").base_url);
  const { cfg, current } = rawBrain();
  cfg.voice ??= {};
  cfg.voice.brains ??= {};
  if (current.provider || current.model) cfg.voice.brains[kindOf(current)] ??= current;
  cfg.voice.brains[kind] = { ...configFor(kind, baseUrl), model: model.trim() };
  writeSettings({ provider: kind, model: model.trim() });
  writeConfig(cfg);
  return inUse().config;
}

export interface BrainState {
  kind: Kind;
  model?: string;
  base_url?: string;
  /** ChatGPT: who is signed in (jevdrive's own sign-in), or how the plan is reached. */
  chatgpt?: string;
  /** Which kinds have a key saved in the Keychain. */
  keys: Record<(typeof KEY_KINDS)[number], boolean>;
  /** The custom server's address, also when another kind is in use. */
  custom_base_url?: string;
}

export async function brainState(): Promise<BrainState> {
  const { cfg } = rawBrain();
  const { kind, config: current } = inUse();
  const has = await Promise.all(KEY_KINDS.map((k) => keychainHas(k)));
  const chatgpt = signedInAs()
    ?? (kind === "chatgpt" && current.api_key_cmd ? "your key command" : cfg.voice?.brains?.chatgpt?.api_key_cmd ? "your key command" : undefined);
  return {
    kind,
    model: current.model || DEFAULT_MODEL[current.provider ?? "openai"] || undefined,
    base_url: current.base_url,
    chatgpt,
    keys: Object.fromEntries(KEY_KINDS.map((k, i) => [k, has[i]])) as BrainState["keys"],
    custom_base_url: kind === "custom" ? current.base_url : cfg.voice?.brains?.custom?.base_url,
  };
}

// ---- model lists -----------------------------------------------------------------------------

/** One fetch per kind (and custom server) per engine start: the picker opens instantly afterwards. */
const lists = new Map<string, Promise<ModelInfo[]>>();

export function listModels(kind: Kind, baseUrl?: string, refresh = false): Promise<ModelInfo[]> {
  if (!isKind(kind)) return Promise.reject(new Error(`unknown kind: ${kind}`));
  const c = configFor(kind, baseUrl);
  const id = `${kind}|${kind === "custom" ? c.base_url : ""}`;
  if (refresh) lists.delete(id);
  let p = lists.get(id);
  if (!p) {
    p = fetchModels(kind, c);
    lists.set(id, p);
    p.catch(() => lists.delete(id)); // a failure is retried next time
  }
  return p;
}

async function getJson(url: string, headers: Record<string, string>, retried = false): Promise<any> {
  const r = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) })
    .catch(() => { throw new Error(`couldn't reach ${new URL(url).origin}`); });
  // A server error (OpenAI's list answered 504 once, Dec 22) is asked again once.
  if (r.status >= 500 && !retried) return getJson(url, headers, true);
  const body: any = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = body?.error?.message ?? body?.error ?? body?.message;
    throw new Error(`${new URL(url).host} answered HTTP ${r.status}${msg ? `: ${String(msg).slice(0, 200)}` : ""}`);
  }
  return body;
}

/** Not chat models (OpenAI's list also has these). */
const NOT_CHAT = /embedding|tts|whisper|dall-e|transcribe|moderation|audio|realtime|^gpt-image|^sora|^babbage|^davinci/i;

async function fetchModels(kind: Kind, c: BrainConfig): Promise<ModelInfo[]> {
  const key = kind === "openrouter" ? "" : await keySource(c)(); // OpenRouter's list is public
  const bearer: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
  switch (kind) {
    case "chatgpt":
    case "openai": {
      const body = await getJson(`${c.base_url ?? "https://api.openai.com/v1"}/models`, bearer);
      // A ChatGPT sign-in gets the plan's catalog (`models`, in OpenAI's order; `visibility: "list"` are
      // the ones meant for a picker); an API key gets `data`.
      if (Array.isArray(body.models)) {
        return body.models.filter((m: any) => m.visibility === "list" && m.slug)
          .map((m: any) => ({ id: m.slug, name: m.display_name ?? m.slug, image: m.input_modalities?.includes("image") }));
      }
      return (body.data ?? []).map((m: any) => m.id).filter((id: unknown) => typeof id === "string" && !NOT_CHAT.test(id))
        .sort().map((id: string) => ({ id, name: id }));
    }
    case "anthropic": {
      const body = await getJson(`${c.base_url ?? "https://api.anthropic.com"}/v1/models?limit=100`, { "x-api-key": key, "anthropic-version": "2023-06-01" });
      return (body.data ?? []).filter((m: any) => m.id).map((m: any) => ({ id: m.id, name: m.display_name ?? m.id, image: true }));
    }
    case "openrouter": {
      const body = await getJson(`${OPENROUTER}/models`, bearer);
      return (body.data ?? [])
        .filter((m: any) => m.id && (m.architecture?.output_modalities ?? ["text"]).includes("text"))
        .map((m: any) => ({ id: m.id, name: m.name ?? m.id, image: m.architecture?.input_modalities?.includes("image") }))
        .sort((a: ModelInfo, b: ModelInfo) => a.name.localeCompare(b.name));
    }
    case "custom": {
      const body = await getJson(`${checkBaseUrl(c.base_url)}/models`, bearer);
      return (body.data ?? body.models ?? []).map((m: any) => m.id ?? m.name).filter((id: unknown) => typeof id === "string")
        .sort().map((id: string) => ({ id, name: id }));
    }
  }
}
