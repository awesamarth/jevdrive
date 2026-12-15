// Sign in with ChatGPT (OpenAI's flow for open-source and local apps): the user's ChatGPT plan pays for
// the voice brain, no API key. Browser sign-in with PKCE and a loopback callback; OpenAI registers this
// installation as a client during the first sign-in. Tokens are for https://api.openai.com/v1.
// Stored in ~/.jevdrive/chatgpt.json (0600). Written from the public protocol docs:
// https://developers.openai.com/siwc/token-sharing-open-source/sign-in
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { jevdriveHome } from "../config";

const ISSUER = "https://auth.openai.com";
const RESOURCE = "https://api.openai.com/v1";
const SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const CALLBACK_PATH = "/auth/callback";

interface Stored {
  host_id: string;
  client_id?: string;
  access_token?: string;
  refresh_token?: string;
  expires_at?: number; // ms
  scopes?: string[];
  email?: string;
}

const file = () => join(jevdriveHome(), "chatgpt.json");

function load(): Stored {
  try {
    return JSON.parse(readFileSync(file(), "utf8"));
  } catch {
    return { host_id: `urn:uuid:${randomUUID()}` };
  }
}

function store(s: Stored): void {
  mkdirSync(jevdriveHome(), { recursive: true, mode: 0o700 });
  writeFileSync(file(), JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  chmodSync(file(), 0o600);
}

let endpoints: Promise<{ authorization_endpoint: string; token_endpoint: string; revocation_endpoint?: string }> | undefined;
const discover = () =>
  (endpoints ??= fetch(`${ISSUER}/.well-known/openid-configuration`, { redirect: "error" }).then(async (r) => {
    if (!r.ok) throw new Error(`ChatGPT sign-in: discovery failed (HTTP ${r.status})`);
    return (await r.json()) as any;
  }));

async function tokenRequest(params: Record<string, string>): Promise<any> {
  const { token_endpoint } = await discover();
  const r = await fetch(token_endpoint, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  const body: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`ChatGPT sign-in: ${body.error_description ?? body.error ?? `HTTP ${r.status}`}`);
  return body;
}

function claims(idToken?: string): Record<string, any> {
  try {
    return JSON.parse(Buffer.from(idToken!.split(".")[1]!, "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

function save(s: Stored, data: any): Stored {
  const scopes = typeof data.scope === "string" ? data.scope.split(/\s+/).filter(Boolean) : s.scopes;
  const next: Stored = {
    ...s,
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? s.refresh_token,
    expires_at: Date.now() + Number(data.expires_in ?? 3600) * 1000,
    scopes,
    email: claims(data.id_token).email ?? s.email,
  };
  store(next);
  return next;
}

/** Browser sign-in. Resolves once the user approved (or rejects with the reason). */
export async function signIn(opts: { log?: (s: string) => void } = {}): Promise<{ email?: string; planUsage: boolean }> {
  const log = opts.log ?? ((s) => process.stderr.write(s + "\n"));
  const s = load();
  store(s); // keep the host id stable from the first attempt
  const { authorization_endpoint } = await discover();
  const state = randomBytes(24).toString("base64url");
  const nonce = randomBytes(24).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");

  let done!: (v: { code: string; clientId: string }) => void;
  let fail!: (e: Error) => void;
  const result = new Promise<{ code: string; clientId: string }>((a, b) => { done = a; fail = b; });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== CALLBACK_PATH) { res.writeHead(404).end(); return; }
    const page = (msg: string) => res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(`<!doctype html><meta charset=utf-8><title>jevdrive</title><body style="font:16px system-ui;margin:3em">${msg}</body>`);
    if (url.searchParams.get("state") !== state) { page("This sign-in link is stale. Start again from jevdrive."); return; }
    const err = url.searchParams.get("error");
    if (err) { page("Sign-in was cancelled. You can close this tab."); fail(new Error(`ChatGPT sign-in: ${url.searchParams.get("error_description") ?? err}`)); return; }
    const code = url.searchParams.get("code");
    const clientId = url.searchParams.get("client_id") ?? s.client_id;
    if (!code || !clientId) { page("Sign-in failed: no code came back."); fail(new Error("ChatGPT sign-in: no code in the callback")); return; }
    page("Signed in. You can close this tab and go back to jevdrive.");
    done({ code, clientId });
  });
  await new Promise<void>((a) => server.listen(0, "127.0.0.1", a));
  const port = (server.address() as { port: number }).port;
  const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
  const auth = new URL(authorization_endpoint);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: s.client_id ?? "dynamic_agent_client",
    redirect_uri: redirectUri,
    scope: SCOPES,
    resource: RESOURCE,
    state,
    nonce,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    ext_agent_host_id: s.host_id,
    ...(s.client_id ? {} : { agent_name_hint: "jevdrive" }),
  })) auth.searchParams.set(k, v);

  log(`Opening your browser to sign in with ChatGPT. If it does not open, visit:\n${auth}`);
  execFile("open", [auth.toString()]);
  const timer = setTimeout(() => fail(new Error("ChatGPT sign-in timed out after 5 minutes")), 5 * 60_000);
  try {
    const cb = await result;
    // Keep the issued client id even if the code exchange fails, so a retry doesn't register again.
    s.client_id = cb.clientId;
    store(s);
    const data = await tokenRequest({
      grant_type: "authorization_code",
      client_id: cb.clientId,
      code: cb.code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      resource: RESOURCE,
    });
    const c = claims(data.id_token);
    if (c.nonce && c.nonce !== nonce) throw new Error("ChatGPT sign-in: identity check failed (nonce)");
    const saved = save(s, data);
    return { email: saved.email, planUsage: !!saved.scopes?.includes("chatgpt.tokens.use.direct") };
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

let refreshing: Promise<Stored> | undefined;

/** A valid access token for the signed-in ChatGPT account (refreshed when close to expiry), or undefined. */
export async function chatgptToken(): Promise<string | undefined> {
  if (!existsSync(file())) return undefined;
  let s = load();
  if (!s.access_token) return undefined;
  if (!s.scopes?.includes("chatgpt.tokens.use.direct")) throw new Error("ChatGPT sign-in did not grant plan usage; run `jevdrive voice login` again and allow it");
  if ((s.expires_at ?? 0) - Date.now() < 120_000) {
    if (!s.refresh_token || !s.client_id) throw new Error("your ChatGPT sign-in expired; run `jevdrive voice login`");
    refreshing ??= tokenRequest({ grant_type: "refresh_token", client_id: s.client_id, refresh_token: s.refresh_token, resource: RESOURCE })
      .then((data) => save(load(), data))
      .finally(() => { refreshing = undefined; });
    s = await refreshing;
  }
  return s.access_token;
}

export function signedInAs(): string | undefined {
  if (!existsSync(file())) return undefined;
  const s = load();
  return s.access_token ? (s.email ?? "(signed in)") : undefined;
}
