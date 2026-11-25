# jevdrive — agent brief

Read this before doing anything. Written Nov 22, 2026 for a fresh agent with no prior context.

## What we're building

**jevdrive**: cheap, fast computer use for any AI agent. TypeSafe's **Jev** model makes the step-by-step UI decisions. **Cua Driver** observes the screen and performs the actions. The calling agent (ChatGPT desktop, Claude Code, Codex, Pi, ...) acts as the "brain" and is only pulled in when Jev gets stuck.

Pitch: *"Jev is the reflex, your agent is the brain."* Frontier-model computer use sends a tree or screenshot to an expensive model on every click. Jev picks from a fixed set of options in ~0.1–0.4 s, at roughly 1/100th of the cost.

## Why (owner context)

- Owner: Samarth Saxena (github `awesamarth`). Main goal: **get TypeSafe's attention** (the company behind Jev) with a concrete, useful product. A pile of demos isn't enough; his earlier "Jev Experiments" got no traction.
- It also serves as a portfolio piece. Quality, honesty of claims, and a clear benchmark matter more than feature count.
- Preferences: TypeScript, **bun/bunx** (not npm/npx), `rg`, tmux for long-running processes. Pi is his daily coding agent. Don't edit unrelated repos.

## Decisions already made (don't relitigate without asking)

1. **Depend on Cua Driver, don't fork it.** Cua Driver is MIT and written in Rust (~490k lines, Mac/Win/Linux). Reasons:
   - On macOS, the Accessibility and Screen Recording grants belong to `CuaDriver.app`, which Cua signs. So we need no Apple Developer ID, no notarization, and no TCC (macOS privacy permission) handling of our own.
   - We get Windows/Linux and upstream fixes for free.
   - Avoids "rebranded cua" optics. Credit it openly: "Built on Cua Driver".
2. **Language: TypeScript on Bun.** Distribute via npm, plus `bun build --compile` single binaries later. Rust was considered and rejected: we don't own the driver, and TS is the owner's main stack. Both SDKs exist in TS.
3. **Name: `jevdrive`**. npm placeholder `jevdrive@0.0.0` published Nov 22 by `awesamarth` to reserve it; private GitHub repo `awesamarth/jevdrive` created (empty, `origin` set). `jevpilot` is taken by an unrelated project, and `jev-pilot` is blocked by npm's punctuation-similarity rule.
4. **Single-install UX:** a `jevdrive setup` command does four things:
   - checks for cua-driver;
   - if it's missing, runs Cua's official installer *after showing the user the command*;
   - runs `cua-driver permissions grant`;
   - writes MCP config and skills for the user's agents.
5. **Jev-first.** Keep the decision provider behind an interface so other models could plug in later. Don't build that out now.
6. **Separate choosing an action from establishing completion (Nov 24).** Without a caller check, ask Jev two independent questions in the same request. Model-only completion is `unverified`, not terminal success. A caller who sees unfinished work can resume on the original surface with guidance. When the caller knows a decisive exact title or URL, `success` replaces the model completion question and finishes on a matching observation, with no final Jev call or extra UI read.
7. **Cua transport: `@trycua/cua-driver` SDK** via `CuaDriver.connect()` to the CuaDriver.app daemon (never `create()`, which silently falls back to an in-process runtime that attributes TCC permissions to our process). If the daemon is down, fail with a clear message.

## Architecture

```
calling agent (ChatGPT desktop / Claude Code / Codex / Pi)
   │  MCP stdio tool or CLI (JSON)
   ▼
jevdrive  ── loop: observe → check success → Jev action / completion → act
   │            └─ on low confidence / stall / needs free text → HANDOFF to caller
   ▼
Cua Driver daemon (via @trycua/cua-driver SDK, connect())
   ▼
OS accessibility + background input → apps
```

### Core loop (per step)

1. **Observe:**
   - Call `get_window_state` (pid, window_id) to get the AX tree as compact markdown, where rows `[N]` are addressed by `element_token` `<snapshot_id>:N`, plus a screenshot.
   - Use `include_screenshot:false` when pixels aren't needed. For re-reads after acting, use diff reads (`since:"latest"`).
   - Default walk is 250 nodes; use `query` / `max_depth` to narrow.
   - We read with `timeout_ms: 3000`: Cua's default 1000 ms budget returned a PARTIAL tree for System Settings (search field missing).
2. **Candidates** (`src/candidates/tree.ts`):
   - Turn tree rows into candidates with stable IDs: `role:label`, plus parent/ordinal on duplicates, not the raw index.
   - Only enabled, labelled, clickable elements: anything with `press`, plus `AXRow`/`AXCell`/`AXLink` (System Settings sidebar rows have no `press` and take their label from a child `AXStaticText`).
   - The action Choice includes `none_of_these`; completion is not an action candidate.
   - No risk filter (owner, Nov 22): Cua executes what it is told and the calling agent owns the goal. The calling agent does not see each click, so safety lives in how it writes the goal.
3. **Decide:** check any supplied `success` against the latest observation. Otherwise a Jev action `Choice` and a separate complete/incomplete/unclear `Choice` share one request and state. Gate actions on `minConfidence` (0.35); strong model completion (0.85 probability) without a competing action is `unverified`. A strong conflict hands off rather than clicking. These thresholds are heuristics, not calibrated guarantees.
4. **Act:** `run_steps` with one click by `element_token` and `observe: {since: null}` (full tree back in the same call). Only clicks for now; Jev never types.
5. **Stop** on a matched caller check (`done`), model-only completion (`unverified`), uncertainty, no progress (two no-ops or a recent cycle), step budget, action failure, or a stop request. Corrective resume requires the original surface; never recreate it by title or URL.

### Handoff payload (the differentiator)

When Jev can't proceed, return structured JSON to the calling agent so it doesn't start over (`summarize()` in `src/loop/run.ts`):
- `run_id`, `status`, `reason`, and `next` (what the caller should do, in words)
- goal, app, window `{pid, window_id, title}`, `snapshot_id`
- `steps_taken` (plain-language history)
- `top_candidates` with probabilities and `target: {role, name}`
- screenshot path, totals (steps, Jev ms, Cua ms, wall ms, input tokens, est. cost)

**Cua element tokens are session-scoped.** A token from our SDK session is rejected in the caller's `cua-driver` session ("pid has no current snapshot in this session"). So handoffs give `role` + `name`, which `run_steps` can target directly (`{click: {role, name}}`, `{type_text: {role:"textfield", name:"Search", text}}`).

The caller can either:
- act itself (e.g. with cua-driver tools directly, or by supplying text), then call `jevdrive` again with `resume`; or
- send a narrower sub-goal.

The calling agent supplies free text such as form values and messages. Jev never invents text.

### Surfaces

- **MCP stdio server** (`jevdrive mcp`, `src/mcp.ts`): `run_task(goal, app, window?, success?, inputs?, max_steps?)`, `run_tasks(tasks[])`, `resume(run_id, guidance?, max_steps?)`, `status(run_id?)`, `stop(run_id)`. ChatGPT desktop supports local stdio MCP (Settings → MCP servers; config shared with Codex in `~/.codex/config.toml`).
- **Library** (`src/index.ts`, package `exports`): `runTask`, `runTasks`, `resume`, `status`, `stop`, `close` for agent frameworks that call jevdrive in-process (same JSON as the MCP tools). Bun-only until there is a build step.
- **CLI** (`src/cli.ts`): `run`, `resume`, `status`, `stop`, `mcp`; JSON on stdout; inspect `status`, not the exit code, for completion. `--expect-title` / `--expect-url` supply a success condition.
- **SKILL.md** (`skills/jevdrive/SKILL.md`): when to use jevdrive, run/resume/type, reading results, rules (Jev clicks without asking, so the caller owns risky goals).
- **`jevdrive setup`** (`src/setup.ts`, built Nov 23): Cua Driver check (or the official installer after showing the command), `cua-driver permissions grant` if needed, daemon running (started via `open -n -g -a CuaDriver --args serve`; `--own-browser` restarts it with `--grant existing-profile` after asking), API key checked with one tiny Jev call and saved to `~/.jevdrive/config.json` (0600; env `TYPESAFE_API_KEY` wins), MCP registered through each agent's own CLI (`claude mcp add --scope user`, `codex mcp add` which ChatGPT desktop shares, `pi mcp add`), skill written to `~/.jevdrive/skills/jevdrive` and symlinked into `~/.agents/skills` (Pi, Codex) and `~/.claude/skills` (same pattern as Cua's skill). Idempotent: re-runs report "already registered"; never overwrites a foreign skill dir. `--dry-run`, `--yes`, `--agents`. Non-interactive without `--yes` changes nothing. MCP launch is absolute `bun` + script path, because Dock-launched apps (ChatGPT desktop) get a minimal PATH where `#!/usr/bin/env bun` would not resolve.
- Installed on this Mac (Nov 23): `bun link` → `~/.bun/bin/jevdrive`; setup run with all three agents; `claude mcp list`, `codex mcp get`, `pi mcp list` all show jevdrive connected with 4 tools. Config backups from before: `~/.jevdrive/backup-20261123/`.
- Results include `final_view` (native: window title + visible static text; browser: title, URL, headings, text), so the caller can see the outcome without its own screenshot. Found via `claude -p` using jevdrive over MCP for "6 + 9 in Calculator": it worked, but Claude spent extra turns trying to look at the display (8 turns, $0.23).
- Every run writes `~/.jevdrive/runs/<run_id>/` (override: `JEVDRIVE_RUNS_DIR`): `run.json` (full state, rewritten each step), `steps.jsonl`, and a screenshot on handoff. Resume and stop work across processes because all state is on disk; stop is a `STOP` file checked before each step.

## External facts (verified Nov 21–22, 2026)

### Cua Driver

- Installed locally: **cua-driver 0.56.4** at `/Applications/CuaDriver.app`, symlinked to `~/.local/bin/cua-driver`. Permissions are granted.
- The daemon runs in tmux session `cua` (`cua-driver serve`). Socket: `~/Library/Caches/cua-driver/cua-driver.sock`. If the daemon is down, restart with `tmux new -d -s cua 'cua-driver serve'`.
- Useful commands:
  - `cua-driver list-tools`, `cua-driver describe <tool>`
  - `cua-driver call <tool> '<json>'`
  - `cua-driver mcp`, `cua-driver mcp-config --client <name>`
  - `cua-driver manifest`
  - `cua-driver status`, `cua-driver doctor`
- TS SDK: `@trycua/cua-driver` (0.56.x, Rust-backed). On macOS it talks to the `CuaDriver.app` daemon. Works under Bun. `callTool(name, json)` returns `{structuredJson, rawJson, images[{mimeType, dataBase64}], isError, errorCode}`.
- Measured Nov 22 on Calculator (5 runs each, small sample): `get_window_state` CLI 62 ms vs SDK 47 ms; `run_steps` click+observe CLI ~1007 ms vs SDK ~574 ms. Inside the loop, SDK click+full-read was ~800–950 ms per action: the gap was **Cua's agent cursor animation**. With `set_agent_cursor_enabled:false` on a named session, native click+full-read median ~530 ms vs ~910 ms (Calculator, 6 clicks × 2 runs each); browser clicks ~0.3 s vs 0.6–1.5 s. jevdrive turns the cursor off by default (`JEVDRIVE_CURSOR=1` shows it). Benchmark arms that drive cua-driver directly keep the cursor on unless we turn it off there too; note it either way. System Settings actions took ~2.2 s (with cursor).
- Installer: `curl -fsSL https://cua.ai/driver/install.sh | bash` (macOS/Linux), `irm https://cua.ai/driver/install.ps1 | iex` (Windows). Telemetry is on by default; document `cua-driver telemetry disable`. Note that the installer auto-wires MCP into Claude Code, Codex and Cursor.
- The API moves fast. Pin a minimum version and feature-check through `cua-driver manifest` / `list-tools`.

### Jev / TypeSafe

- Endpoint: `POST https://api.typesafe.ai/v1/systemone` with `Authorization: Bearer $TYPESAFE_API_KEY`.
- Request body: `{model, state, questions}`. `model` is `jev-latest`, which currently points to `jev-1.14.0`; pin the version for benchmarks.
- TS SDK: `@typesafe-ai/sdk` (0.7.0). **Broken on Bun as shipped:** `bufferResponse()` locks and releases the original body reader; Bun then marks the body used and `res.text()` throws `ERR_BODY_ALREADY_USED`. Workaround in `src/decide/client.ts` (custom `fetch` that pre-buffers and hides `body`). Worth reporting to TypeSafe.
- Measured latency (ours, not TypeSafe's claim): Nov 21 night, 310–630 ms per decision on ~1.5k-token Calculator states. Nov 22 morning, 0.8–2 s per decision, and a tiny 3-option call varied 355 ms–4.2 s while a plain HEAD to the API varied 0.3–1.5 s, so network/API variance. Benchmarks must report median and p90 and the time of day.
- Primitives:
  - **Choice**: up to 255 options; returns `choice`, `probabilities`, `confidence`.
  - **Score**: 2–10 ordered levels.
  - **Noul**: yes/no, returns a probability and no confidence.
- Questions are answered independently and in parallel. Question IDs aren't sent to the model, so instructions must carry the full meaning. Always include an "other"/abstain option.
- Limits: 64k tokens per request, 32k for state plus the longest question. An opt-in header raises this to 262k. Images and the experimental `box` question type are behind opt-in headers.
- Price is about $0.042 per 1M input tokens; output tokens are free.
- Known weaknesses:
  - multi-step state tracking: it repeats no-op actions;
  - math and logic;
  - overconfidence when it's wrong.
  - So no-progress detection lives in code (completion itself is Jev's call, decision 6).

## Milestones

1. **Spike (do first):** one step end to end on macOS.
   - `get_window_state` on a simple app (TextEdit or Calculator) → build candidates → a live Jev Choice → `run_steps` with `observe` → check the result.
   - Log latency and tokens.
   - Needs `TYPESAFE_API_KEY`. **Ask Samarth for it; never commit it** (`.env` + `.gitignore`).
2. **Loop:** a multi-step `run_task` with no-progress detection, risk filtering, a step budget, and run folders.
3. **Handoff and resume** contract, plus the MCP server and CLI.
4. **Setup command** (cua-driver check/install/permissions, MCP config for ChatGPT desktop/Codex, Claude Code, and Pi) and a SKILL.md.
5. **Browser support (owner: "the most important", Nov 22; isolated mode built, see Browser findings).** Pulled ahead of the benchmark. Chrome via Cua's browser tools (`get_browser_state` semantic_v2: visible content first, typed action refs, continuation; `browser_click` etc.), scroll as a reserved option, wait for page load. Safari is not supported by Cua's browser tools.
6. **Benchmark** (see Benchmark plan below). This is the artifact to show TypeSafe.
7. Later: Windows/Linux validation in VMs, other driver adapters.

Status (Nov 22): 1–3 work on macOS. Calculator tasks finish end to end; System Settings "search Bluetooth" ran handoff (needs text) → caller typed via `run_steps` by role/name → `resume` → Jev clicked the result row and chose `goal_complete` (window title became "Bluetooth"). MCP smoke test (`spike/mcp-smoke.ts`) passes. Browser: Safari/Wikipedia test failed (see Known gaps). Nothing committed yet.

## Browser findings (Nov 22)

- AX route (Safari, `get_window_state`): page links are in the tree, but a Wikipedia article is 1000+ nodes, offscreen content is mixed in, and the first read after launch only had the browser chrome.
- Cua's typed browser route works for Chrome: `browser_prepare` → `get_browser_state` bind (`binding_quality: exact`) → `browser_navigate` → `get_browser_state` `snapshot_format: semantic_v2`. The snapshot ranks visible content first: Wikipedia gave 99 refs (29 clickable with names), outline ~11.7k chars, `complete:false`, 4318 offscreen nodes omitted. Each ref has `role`, `name`, `actions` (`click`/`pointer`/`type`), `visibility` (`in_viewport`/`near_viewport`/...).
- Scroll: `browser_pointer {action:"scroll", x, y, delta_y}` ~100 ms, snapshot ~0.6 s. Reaching the "abacus" link took 15 scrolls of 700 px; `browser_click` on its ref opened the Abacus article. At the end of a page a scroll leaves the refs unchanged (detectable). `effect` is `unverifiable` here too.
- Profiles: `isolated_new` launches a driver-owned Chrome in the background with no prompts and no login state; it **ends with the Cua session** (CLI exit or 5 min idle). The user's own Chrome needs `cua-driver serve --grant existing-profile`, a Chrome "Allow remote debugging?" prompt (once per connection; reused up to 8 h / 30 min idle), and Chrome in front or on another Space.
- Session labels cannot be reused after `end_session`.

### Browser support as built (`src/surface/browser.ts`, Nov 22–23)

- **Any Chromium browser, not just Chrome** (owner, Nov 23): Chrome, Brave, Edge, Chromium, Vivaldi, Opera (`src/surface/browsers.ts`). `app: "Brave"` (or bundle id) picks the browser; with no browser named, "mine" uses the frontmost running Chromium browser. Safari/Firefox are not Chromium: drive them as native apps.
- **"mine" tested on Brave (Nov 23):** daemon restarted as `cua-driver serve --grant existing-profile` (tmux session `cua`; it now always runs with this grant on this Mac). First attach refused with `background_unavailable` (the consent prompt needs the browser in front); we retry `browser_prepare` once with `delivery_mode:"foreground"`. After the owner allowed it, later runs reused the connection with no prompt. A `url` opens in a **new tab** (`launch_app` with `urls`) and we bind the tab whose URL matches; binding "the active tab" right after opening picked the user's previous tab (an npm page) once. Brave "open the mechanical calculator article": done in 6.6 s, 1 click, ~$0.0003.

- `run_task` with `url` (default `browser: "isolated"`) or `browser: "mine"`; naming a Chromium browser in `app` without `url` means mine. Native apps and browser tabs share one `Surface` interface (`src/surface/`), so the loop is the same.
- Browser readiness: read immediately. A usable snapshot has rendered content or refs (including offscreen), not necessarily a clickable control. Cua exposes no load state; a bare HTTP document root could be a streaming page, so retry with bounded backoff (~3.6 s plus the last read). `about:blank` and post-scroll reads don't wait. Local Chrome probe: text-only page observation 4.16 s → 6 ms; a streaming page with a 1.2 s body delay still returned the heading, including after a click. These are spot checks, not end-to-end speed claims. Controlled local end-to-end offscreen link → text-only destination passed. In a separate live Wikipedia smoke, an early Abacus query returned no matches and a later query returned two exact rendered links, so the uniqueness guard prevented the shortcut; no broad claim of live-site reliability. Click candidates still require a label, a click action, a non-text role, and `in_viewport`/`near_viewport` visibility.
- Bind right after launching the isolated Chrome can refuse ("could not prove this page belongs to that window"); `attach()` retries and re-lists windows each time.
- Post-click browser reads: observe immediately instead of sleeping 300 ms. If the usable view is unchanged (focus alone doesn't count), retry for up to the original 300 ms budget; a blank loading shell still gets the readiness budget. Never replay the click. Local Chrome spot checks: instant navigation action+read 398 → 95 ms, immediate in-page update 825 → 502 ms; slow navigation, delayed in-page updates, and an offscreen link all verified. Browser typing and scroll were not changed.
- Hydration (Nov 24, MDN): a page can render controls before its scripts make them work. A press made then is silently dropped (Cua reported `confirmed` for a dropped press and `unverifiable` for one that opened search), and the page's own later changes look like the press's effect. Cua exposes no load or hydration state, so nothing proves readiness. The loop therefore reads the page while Jev decides (`BrowserSurface.watch`): if the clickable elements or URL changed, the decision is discarded and made again (at most 2 per step); new elements alone only discard a stop/scroll/handoff decision. A press made on a page seen changing is reported to Jev as uncertain. Rejected (guesses, footguns): a fixed settle wait, an extra "did the press take effect?" question with automatic re-press (toggle risk; still 3/5 on MDN), and gating on summed action probability (acts when Jev is split between controls that do different things). The 300 ms sleep after browser typing is gone. Cost: on pages that change while loading, a discarded decision is an extra Jev call (Wikipedia: one discard, ~3 s longer). Handoffs report `editable_fields`; when empty, `next` says `type` would fail.
- Caller `inputs` (Nov 25): text the caller already knows (search terms, form values) is offered to Jev as "type this caller text into visible field F (and press Enter)" options, each input used once. Jev still never writes text; it only picks the field. Removes the handoff round trip for search/form tasks (the Codex MDN run spent 5.1 s between handoff and resume). Direct MDN check: 2/3 done with no handoff (~5.3 s inner); the third handed off because Jev split between two Search buttons (0.34, under the gate). Native typing through inputs uses Cua `type_text` by role `textfield` + name and is untested.
- Async content (Nov 25, MDN search results): the results page renders header and search box at once and the results ~2.2 s later, with no loading indicator. jevdrive read it immediately and Jev scrolled to the footer; Codex then needed 3 resumes (45 s end-to-end, passed). Fixes: (1) a `wait_for_page` browser option Jev can choose when expected content hasn't appeared; it ends on the first page change (backoff reads), and if a wait changes nothing it isn't offered on that page again; (2) re-deciding while the page changes is bounded by time (`PAGE_LOAD_BUDGET_MS`, 6 s, shared with the wait), not a count of 2: the count let the third decision (a scroll) through while results were still loading. Both are ceilings, not delays. Results-page start: 3/3 then 1/1 verified, ~3.0–3.6 s inner, no handoff.
- Browser history now says what a same-page action changed (`appeared: …; gone: …`, up to 3 names each, text fields included), so Jev can judge whether a press worked; a page's own changes after a press otherwise look like its effect. Browser only: native history unchanged (Calculator not retested; screen was locked).
- Known, not fixed: on a cold MDN homepage the first press of "Search the site" is sometimes dropped before the page's scripts are ready, and the page looks quiet during Jev's decision, so nothing detects it. Homepage with `inputs`: 2/4 verified; the 2 failures are clean handoffs with `editable_fields: []`. Cua exposes no readiness signal; don't add a fixed settle wait or forced re-press (both tried and rejected). Pages already loaded (existing-profile tabs) are not affected. Checked Cua 0.56.4 on Nov 25: no load or lifecycle field in `browser_navigate` (returns url, refs_invalidated), bind, `semantic_v2` snapshots (`complete` is about the output budget) or `get_session`; the legacy `page` tool needs Chrome's "Allow JavaScript from Apple Events", a browser security setting we don't change. Decision: leave as is. The upstream ask, if we ever file one (ask Samarth first; it's public): CDP lifecycle state (`load`, `networkIdle`) in `get_browser_state`, and `browser_click` reported `effect: confirmed` for a press that had no effect.
- Scroll: `scroll_down` is offered until a scroll stops moving the page; `scroll_up` only after that (Jev kept drifting to scroll_up mid-search otherwise). We track "N screens down from the top" and put it in the state. Wikipedia "find the abacus link": 2/2 done, 18 scrolls + click, ~40 s, ~82k Jev tokens (~$0.0034). Before these rules: Jev turned back after 4, then 11–12 screens. Scroll optimised Nov 23: one snapshot per scroll (was two), no readiness wait after a scroll, ~0.8 screen per scroll: Cua time per scroll ~1.5 s → ~0.73 s median; same task 2/2 done in ~26–28 s (was ~40 s), 16–18 scrolls. The semantic snapshot (~0.6 s) is now the cost.
- Page-wide link lookup (Nov 24): Jev can choose a quoted or title-cased goal label and ask Cua for a scoped query instead of scrolling. Only click a unique, exact, rendered link from a complete, fresh same-page result; no URL synthesis or foreground input. A first clean miss permits one same-label retry when a later outline changes. No retry for ambiguous or incomplete queries; otherwise use the viewport. Verified in an isolated Chrome spot check with dynamically inserted links: miss → unique click, miss → second miss, and miss → ambiguous (no click), with no third attempt. Standalone verified Calculator → Abacus: 0 scrolls, 2 decisions, 8.23 s including cold Chrome launch, 7,338 Jev input tokens (~$0.00031 at listed rate). Not comparable end-to-end against Codex arms; browser startup/first observations represented ~5.1 s. `JEVDRIVE_BROWSER_FIND=0` disables the shortcut for debugging.
- Duplicate-link scope: a goal sentence such as `Follow the "Abacus" link in the section "Precursors to the electronic calculator".` selects a named section through Cua's exact `scope_ref`; click only a unique match in the complete subtree and never substitute an unscoped same-name link. The typed refs don't prove destination equality, so generic duplicates stay ambiguous. Real isolated Chrome probe passed Calculator → Abacus in 5.43 s including launch, one click and zero scrolls (Jev ~ $0.00033; no Codex in that probe).
- Typing: the caller can't reach our browser session, so `resume` takes `type: {text, field?, submit?, secret?}` and jevdrive types it (`browser_type`, `\n` = Enter). Jev still never invents text. `secret` types then permanently hands off that run without sending a post-input screen to Jev or saving a screenshot. Clear sensitive UI before starting a new run; CLI arguments may still appear in shell history/process listings. Wikipedia "open Ada Lovelace" over MCP: handoff (low confidence) → resume with type "Ada Lovelace" + Enter → done.
- `mine` without the daemon grant fails fast (~1.3 s) with instructions. The grant gives Cua CDP access to the logged-in profile.
- Isolated Chrome dies when the CLI process exits; plain CLI resume may reopen a fresh one at the last URL (history says so), but `resume --type` requires the original tab. Existing-profile resume requires the original live tab capability: if it expired or belonged to another process, start a new task after selecting the intended tab. Never fall back to another active tab. The MCP server normally keeps isolated tabs alive until Cua's idle timeout.

## App probes for the benchmark (Nov 23)

- ChatGPT computer use opens all 7 approved apps headlessly (one `codex exec`, ~79k input tokens).
- Clock: fine (tabs are radio buttons). Notion (Electron): AX tree works, 66 candidates on the home page, but it shows the owner's private page titles.
- **Spotify (before vision mode): jevdrive could not drive it.** CEF app: AX tree has only the window buttons and menu bar, and Cua's browser route refuses (`browser_route_unavailable`, not a recognized browser). Screenshot-based agents (ChatGPT) can. Fix would be the image/`box` fallback.
- **Finder:** items and sidebar cells have only an `open` action; single click selects, `double_click` performs AXOpen. Candidates with `open` (and no `press`) now get kind `open` → double click. Finder's tree also contains a top-level `AXScrollArea (desktop)` with every Desktop file: `windowOnly()` drops it from candidates and from what Jev sees. Finder regression Nov 24: Jev declared done in `Projects` with `Archive` only listed. An app-specific prompt passed one retest (4.69 s) but failed the later matched spot check (`done` 0.51 vs `open Archive` 0.49). The shared stop policy now replaces the Finder-only prompt; `current_window_title` and explicit `open` descriptions remain.
- Completion smoke Nov 24 (not a comparison batch): same failed Finder goal, new dedicated windows and independent title + marker check. Plain goal reached Archive in two opens (3.10 s inner, $0.000408), but Jev still abstained at the end. With `window_title_is: "Archive"`: two opens and two Jev requests, verified `done` (2.76 s inner, $0.000261); no final inference. A separate isolated Chrome local fixture verified `url_is`, one link click and one Jev request (11.73 s including launch, $0.000030). Logs in `/tmp` under `jevdrive-completion-{LA6lYB,browser-oVsM5b}`. No live vision or Windows/Linux validation for this change.
- Candidate labels (Nov 25): containers (AXRow/AXCell) now take their label from un-indexed child text (`- AXStaticText = "Recents"`), and a container and the same-label cell inside it are one option. Before, Finder's sidebar rows were missing and six bogus `row:Eject`/`cell:Eject` options appeared (from the volumes' Eject buttons), clicks that would have opened a mounted volume. Action question wording picked by offline A/B on captured states (`/tmp/jevprobe/states.json`, `prompt-ab.ts`): "Which listed option is the next step toward the goal… An item that is only listed has not been opened yet." Root of a nested Finder path: P(right) 0.40→0.66, P(none_of_these) 0.54→0.15; Calculator, MDN and done states unchanged. A 6-level Finder path that handed off after 3–4 folders now completes (2/2, verified).
- Parallel runs (Nov 25): independent tasks in different apps run concurrently in one process (background input, per-app locks). Finder 6-level path + Calculator 7+6 + local browser link: sequential 14.2 s, concurrent 5.6–6.8 s, all verified. Codex sends several run_task calls in one turn but executes them one after another, so MCP has `run_tasks` (up to 5 tasks, run concurrently, one result each). With it visible Codex chose it 2/2 for two independent tasks: both done in 3.0 s vs 5.9–7.3 s as two run_task calls.
- Completion question wording picked by offline A/B on 14 captured states (5 done, 9 not done, including the Projects/Archive trap), 3 rounds: stopped on 14/15 done states, 0/27 false stops, trap 0.65–0.69. Plainer wordings stopped falsely on the trap (up to 0.98). A local link task without a success check now ends `unverified` (model_complete, 3/3) instead of `completion_uncertain`.
- Caller overhead (Nov 25, Codex gpt-6.2-astra medium, no GUI work): replying "ok" took 11.5–28 s, calling jevdrive `status` then replying 19.3–19.5 s; the jevdrive Finder task was 22.0 s. Model latency per caller turn is large and variable and doesn't drop at low reasoning (11.6 s). So: jevdrive without a handoff is at the 2-turn floor of any tool use; every handoff costs a full caller turn; the advantage over per-step tools grows with step count. Codex sometimes spends a turn listing MCP resources (~6 s); server `instructions` say there are none (didn't stop it in 1 of 2 runs). MCP server starts in ~80 ms. `success` schema is now one object with two optional fields (no anyOf) for strict function-calling harnesses. MCP `max_steps` above 50 is clamped to 50 instead of rejected (a rejection cost Codex a full turn).
- MCP server exit (Nov 25): it now ends its Cua session on stdin close and SIGTERM/SIGINT/SIGHUP. Before, every isolated Chrome a run opened (~10 processes) outlived the server; the CLI already cleaned up. SIGKILL can't be handled. Per Cua docs, ending a session ends only isolated browsers that session launched; attachments to an existing profile have no lifecycle.
- Native start (Nov 25): Cua `launch_app` takes ~540 ms even for a running app (`list_apps` ~40 ms). `openApp` now uses a running app's existing window and launches only when there is none: 600–770 ms → 21–32 ms. A native AX read is 40–70 ms, so the second startup sample is not worth moving.
- Jev cost check (Nov 25): TypeSafe's site says $42 per billion input tokens ($0.042/M), matching the code. All run logs found (228 runs, 663 requests, 2.28M tokens) estimate ~$0.10 plus ~$0.01 of offline A/B; the owner's bill showed ~$0.06, so if anything the estimate is high. The per-task costs in comparisons are >99% the caller (Codex at OpenAI list price); Jev is ~$0.0003 per task.
- Fixtures must not contain the owner's file names. Keep the automated suite to at most five tests (owner's request).

## Vision mode (built Nov 23, `src/decide/vision.ts`, `visionStep` in `src/loop/run.ts`)

- Trigger: a native window whose tree yields 0 candidates (`vision: "auto"`, default). One `jev-preview` request with the screenshot (images opt-in header): separate action Choice and target Box, plus the same completion Choice used in the AX loop unless the caller already supplied a check. We click the box centre via Cua `click {x, y, capture_id}` (screenshot pixels; capture-bound so a stale screenshot is refused), wait 700 ms, look again. Gate on the Choice confidence only: box confidence was 0.28–0.5 on correct boxes. No-progress = 3 clicks on the same spot in a row (tree fingerprints don't work: the tree is empty and Spotify's progress bar moves).
- No `cua-perception` extension needed (that one is frozen, AGPL OmniParser, catalog not available here).
- Spotify, Nov 23, checked by looking at the screenshot after each run: "open Search" done, 1 click, 6.7 s; "open Liked Songs without playing" done, 1 click, 12.5 s; "go Home, then open gym from the shortcuts" done but 4 clicks for 2 needed (it reopened Home after gym was already open), 20.5 s, ~17k tokens. Nothing played.
- Per vision call: 1.4–6.2 s, ~3.35k input tokens. jev-preview pricing not verified; cost assumes jev-1.14.0's rate.
- Jev has no memory between requests: it only knows past steps through our `history` strings, which in vision mode can't name what was clicked. Added (Nov 23): the screenshot from before the last click goes with the current one (`screenshot_before_the_last_click` / `screenshot_now`); **Off by default** (owner's call: no measured benefit, slower); `JEVDRIVE_VISION_PREV=1` turns it on. A/B on the procedural Spotify goal ("go Home, then open gym"), 5 runs each, interleaved, graded by looking at the final header crop: without 4/5 (1 Cua refusal, `off_space_or_ax_unresolved`), with 5/5; both always 2 clicks, so the earlier 4-click repeat did not recur in 10 runs and no benefit is shown yet. Cost of the pair: median wall ~10.3 s → ~13.9 s, ~10.2k → ~16k tokens per task.
- That Cua refusal is now retried once with a fresh screenshot and decision.
- Goals: the calling agent writes them; the MCP `goal` description and SKILL.md now show end-state vs click-list examples (Claude Code earlier sent "Clear the calculator, then press 6, +, 9, =" despite the old description).
- Known weakness: history says only "clicked an element in the top left (29% across, 6% down)"; Jev can't name what it clicked, and Spotify's window title never changes, so it loses track of progress.

## Notion probe (Nov 23)

- Owner made a test page "Jevdrive Testing" with subpages "Scientists reveal", "smoove off", "Is it really over".
- Cua's 800-node walk stopped before the subpage links. The full read showed another open tab's AX subtree, even with the sidebar collapsed. `MAX_ELEMENTS` is now 2000; for benchmarking, use a single fixture tab with the sidebar collapsed and check that the AX tree doesn't include other tabs before sending it to any model.
- Initial probe: five runs reported `done` with the target title and two reported `done` while still on the parent (confidence 0.45 and 0.48). These weren't independently graded, so don't report them as a pass rate. The subsequent run was confounded by the owner reopening Notion; it doesn't verify same-window navigation or retry recovery.
- Controlled smoke `2026-11-23T18-29-01-276Z-mtp1`: single fixture tab, sidebar collapsed, same Notion PID and window ID immediately before and after. Parent shown initially; Jev clicked `smoove off` once and chose `goal_complete`; an independent read and local final screenshot confirmed the child heading. Not a benchmark sample. This predates the shared stop policy.
- Native retry is limited to Cua's explicit action-phase `element_token is stale` refusal. Cua sometimes refinds an invalidated token inside `run_steps`; deliberately invalidating a fixture breadcrumb token still opened the parent in the live check, so that did not exercise the refusal branch. The refusal matcher has unit coverage.

## Benchmark plan (agreed Nov 22)

- Same caller across the three arms so only the tool differs: **A** Codex + ChatGPT computer use (`cua_repl`, the bundled OpenAI adapter), **B** Codex + Cua Driver (`@trycua/cua-driver` / TryCua), **C** Codex + jevdrive (which uses Cua Driver underneath). All use `gpt-6.2-astra` at `medium` reasoning. Skip the Claude arms for this run (usage limit).
- Browser tracks: shared dedicated Chrome profile for the main comparison, subject to the same profile being available to all three arms; separate existing-profile track in the owner's Brave on agreed public test tabs only. Report separately and record unsupported arms instead of substituting Chrome.
- **Formal benchmarking paused at the owner's request Nov 24.** Do not start or resume batches until explicitly reauthorized. Keep all existing results. Optimize for the fastest and cheapest verified task completion; hill-climb against both vanilla Cua Driver and ChatGPT Computer Use with small real-task checks. Report end-to-end wall time and total model cost separately from the inner loop. Spot checks are not leaderboard claims. CLI sessions and warm MCP reuse are deferred. When authorized again, use verified resets and independent grading, and report success, wall time, tokens, and API list-price estimates. Raw logs live outside the repo in `~/.jevdrive/benchmarks/`.
- Calculator completed 15/15. Owner removed Notion from the suite after 5 valid runs because the parent reset wasn't reproducible; keep all existing results and do not include Notion in aggregate comparisons. The first native-pipe startup failure and Codex MCP approval denials were harness issues, not benchmark failures. Enable only the assigned GUI MCP server and approve the needed native tools per invocation, not globally.
- Apps: Calculator, System Settings, Finder, Clock, Spotify, Google Chrome, and Brave as a separate existing-profile track. No Slack/Discord/Telegram/WhatsApp (risk of sending). Owner approves each app in ChatGPT → Settings → Computer use ("Always allow").
- Owner will also run 3–4 tasks by hand in the ChatGPT app to sanity-check arm A.
- ChatGPT computer use, headless: `codex exec --json --skip-git-repo-check -c mcp_servers.cua-driver.enabled=false "<prompt>" < /dev/null`. Its tool is the `cua_repl` MCP server (`~/.codex/plugins/cache/openai-bundled/unified-computer-use/*/.mcp.json`, a `node_repl` that talks to a native pipe). It only works while **ChatGPT.app is running** (else "Sky Computer Use native pipe startup failed"), and each app needs approval (else "Computer Use was not approved to use <App>"; headless runs cannot answer the prompt). Trial: 5+3 in Calculator, 27 s, ~87k input tokens (62k cached); it pressed all four buttons in one JS call.

## Known gaps and footguns

Not built yet:
- **Scroll in native apps.** Browser has scroll options; native windows do not (AXPress usually works on offscreen rows anyway).
- **Menus.** `AXMenuBar`/`AXMenuBarItem` rows are excluded from candidates, so Jev cannot use app menus (`invoke_menu` exists in Cua).
- **Readiness (native).** `openApp` returns as soon as a window exists; the first read can come before content loads. Browser readiness is handled.
- **Typing.** Jev never types. Text needs a handoff; the caller answers with `resume` + `type`.
- Cua `effect` / `escalation` fields are ignored; we only check `ok` and the tree.
- Image/`box` fallback. Windows/Linux paths in setup are untested.

Footguns:
- **API key:** Bun loads `.env` only from the cwd; outside the repo the key comes from `~/.jevdrive/config.json` (written by setup).
- **Daemon grant is not persistent:** `--grant existing-profile` lasts until the daemon restarts (reboot, Cua update). Then "mine" browser runs fail with instructions to re-run `jevdrive setup --own-browser`.
- **Jev limits:** max 255 options per Choice (Wikipedia had 264 candidates; `decide()` now splits into groups of 250 in one request and settles disagreements with a second call). State + longest question must stay under 32k tokens; tree size is not capped yet (800-element Safari read was ~34k chars).
- **Jev cannot plan sequences.** K positional questions ("which is press #i") in one request failed 5/5 on Calculator: positions after the second blur (5 → 5 → 3 …) with 0.8+ confidence. One decision per click. Script: `spike/multi-press.ts`.
- **No-progress detection** compares tree fingerprints. Cua reports `effect:"unverifiable"` for ordinary AXPress clicks whether or not anything happened, so it cannot tell us. Native windows read twice back-to-back at startup and blank lines that changed on their own (`src/loop/progress.ts`). Browser tabs start from one usable observation and keep fresh post-action reads. A local Chrome probe showed that the second startup read only caught a self-updating counter when the tick landed between those reads; browser tabs no longer pay for this extra sample. Live changes may mask an ineffective click; the step budget is the backstop. No fixed sampling delay.
- **Window choice:** frontmost window = highest `z_index` from `list_windows` with a pid (verified with two Chrome windows); callers can pass a title substring (`window`).
- **Concurrency:** atomic exclusive app-PID and run-ID locks in `~/.jevdrive/locks`, shared even across output directories. Lock before opening a browser URL or typing on resume. Never automatically steal a stale lock; if a process died, stop all jevdrive controllers before manually removing the named lock file. **Step cap:** defaults to 12 on CLI and MCP, validated within 1–50 per call, and preserved on resume unless overridden.
- **Benchmark contamination:** Codex reads the global `~/.agents/skills/cua-driver` skill and tried cua-driver in the ChatGPT-computer-use arm. Each arm must see only its own tool. The Codex shell sandbox also could not reach the cua-driver socket ("daemon is not running"), so arm B needs the sandbox relaxed.
- **Codex fixed overhead:** ~60–85k input tokens per run before doing anything; it applies to arm C too, so jevdrive savings show on long tasks, not short ones.
- Run folders: `jevdrive clean [--older-than 7d]` deletes finished runs.

## Rules

- Don't claim numbers you haven't measured. Mark anything inherited from Cua as untested by us.
- Never run destructive UI actions (delete/send/buy/pay/close unsaved) in tests unless the user explicitly asks.
- Ask Samarth before any real npm publish, before pushing, and before making the GitHub repo public. Keep this AGENTS.md (it mentions the TypeSafe-attention goal) out of the public repo or rewrite it first.
- Keep this file current when decisions change.
