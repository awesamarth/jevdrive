# jevdrive

**Cheap, fast computer use for agents.** Your agent gives jevdrive a goal ("open the Bluetooth page in System Settings", "find the AbortController reference on MDN"), and jevdrive does the clicking. [TypeSafe](https://typesafe.ai)'s Jev model picks each step in about half a second for a fraction of a cent; [Cua Driver](https://cua.ai/docs/cua-driver) performs it in the background through the app's accessibility tree or the browser page. The agent only steps back in when it's needed: to supply text, or when Jev is unsure.

It works in native apps and in your own browser, with your logins: jevdrive opens its own tab there and never touches your other tabs.

> **Alpha.** macOS only so far. Expect rough edges; issues welcome.

## Why

An agent that operates a GUI itself reads the screen, thinks, clicks, and repeats, paying a full model turn per click. jevdrive turns a click-heavy task into one tool call. In a small spot check (same agent, same tasks, only the GUI tool changed; each outcome checked in the app; median of 5 runs, every run passed):

| Task | jevdrive | ChatGPT Computer Use | Cua Driver, used directly |
|---|---|---|---|
| Wikipedia: follow one link | **16.7 s · $0.09** | 19.4 s · $0.36 | 38.1 s · $0.18 |
| Local site: find a page through ~5 links | **13.5 s · $0.10** | 28.3 s · $0.19 | 46.6 s · $0.20 |
| Order form: 3 choices, 4 pages | **14.3 s · $0.10** | 21.7 s · $0.17 | 48.6 s · $0.22 |
| Finder: open a folder 6 levels deep | **14.4 s · $0.11** | 29.4 s · $0.14 | 34.9 s · $0.15 |
| Wikipedia: follow 3 links in a row | **21.0 s · $0.10** | 32.2 s · $0.41 | 47.5 s · $0.18 |
| Calculator: 1234 × 56 | **14.3 s · $0.07** | 14.7 s · $0.10 | 33.4 s · $0.15 |

Agent: Codex with `gpt-6.3-astra`, medium reasoning. With Claude Code (Claude Opus 5.5, medium), jevdrive against Cua Driver used directly:

| Task | jevdrive | Cua Driver, used directly |
|---|---|---|
| Wikipedia: follow one link | **8.9 s · $0.02** | 18.6 s · $0.13 |
| Local site: find a page through ~5 links | **8.1 s · $0.02** | 25.8 s · $0.20 |
| Order form: 3 choices, 4 pages | **9.1 s · $0.02** | 29.6 s · $0.28 |
| Finder: open a folder 6 levels deep | **10.5 s · $0.02** | 17.7 s · $0.16 |
| Wikipedia: follow 3 links in a row | **12.6 s · $0.03** | 24.7 s · $0.18 |
| Calculator: 1234 × 56 | **8.9 s · $0.02** | 11.8 s · $0.07 |

Cua Driver 0.85 (Dec 23) replaced its browser tools with one that runs several steps of JavaScript per call, and it is much faster than in the tables above. The browser tasks again on the day it came out (Claude Code, Claude Opus 5.5, medium; median of 3 runs, all passed):

| Task | jevdrive | Cua Driver 0.85, used directly |
|---|---|---|
| Wikipedia: follow one link | 9.2 s · $0.02 | **8.5 s** · $0.05 |
| Local site: find a page through ~5 links | **7.3 s · $0.01** | 17.8 s · $0.07 |
| Order form: 3 choices, 4 pages | **7.0 s · $0.02** | 19.8 s · $0.07 |
| Wikipedia: follow 3 links in a row | **11.9 s · $0.02** | 17.5 s · $0.14 |

Cua's browser connection was made before its timed runs; without that, its new browser tool refused to attach while Chrome was in the background. These are all click-through tasks, which is what jevdrive is for; reading data out of a page wasn't tested.

The jevdrive column of the Claude Code table was re-measured on Dec 18 for 0.1.0-alpha.7 (30/30 passed); the other columns and the Codex table are from Dec 14. Times are end to end, including the agent's own thinking; cost is the estimated API list price for the agent plus Jev (Jev's own share is under $0.001 per task). One Mac, a handful of runs: a spot check, not a benchmark.

## Install

Requires macOS, Node.js 22+ (or Bun), and a [TypeSafe API key](https://typesafe.ai).

```bash
npm install -g jevdrive
jevdrive setup
```

`setup` installs or checks jevdrive's driver. On Apple Silicon that's [Poltergeist](https://github.com/awesamarth/poltergeist), jevdrive's fork of [Cua Driver](https://github.com/trycua/cua) (MIT) with faster clicks and browser tools, downloaded from GitHub and checked against a pinned SHA-256 and its signing certificate. Otherwise it shows you the official [Cua Driver](https://cua.ai/docs/cua-driver) install command first. It then walks you through the driver's macOS permissions, saves your TypeSafe key to `~/.jevdrive/config.json`, and registers the jevdrive MCP server with the agents it finds (Claude Code, Codex / ChatGPT desktop, Pi), along with a skill that tells them when to use it. It's safe to re-run; `--dry-run` shows what it would change.

jevdrive can use your own browser (Chrome, Brave, Edge, Chromium, Vivaldi, Opera) with your logins. `setup` asks which ones to check now; each asks "Allow remote debugging?" once: click Allow. Add another later with `jevdrive setup --browser brave`, or turn this off with `jevdrive setup --no-own-browser` (browser tasks then run in a separate browser without your logins). If Cua Driver's daemon isn't running, jevdrive starts it on the next run. On macOS 27 and later, see [Troubleshooting](#troubleshooting) if a browser shows "access was blocked".

## Use it

### From an agent (MCP)

Once set up, ask your agent to do a GUI task. It calls:

- `run_task`: one goal in one app or browser tab.
- `run_tasks`: several independent tasks at once, in different apps.
- `read_page` and `batch`: read the selected tab of a running Chromium browser, then apply many choices on that page without a Jev call per action.
- `resume`: continue after a handoff (for example, with text to type).
- `status`, `stop`.

### Several choices on one page

The calling agent reads the questions and chooses the answers. `read_page` returns the page as text in reading order, with a number on every checkbox, radio and button, and a `page_id`. Use the IDs from that read, not the example numbers below.

```bash
jevdrive read-page --app Brave
jevdrive batch '[{"id":1,"checked":true},{"id":2,"checked":false}]' --app Brave --page-id <page_id>
```

The same operations are available as `readPage({ app })` and `batch({ app, page_id, actions })` in JS. Use `window` to narrow the window by title. A changed snapshot is refused before input. Options with the same name ("True" under every question) get their own numbers. `complete: false` means the page was too long to read whole. `covered` counts items hidden under something on the page, such as a sticky bar or a popup; they are not listed. Use `checked: true` for a radio, either boolean for a checkbox, and omit `checked` to click a button. No submit click is added.

Actions run in order on one tab, not in parallel. The batch skips selections already in the requested state, stops on a driver error and checks the resulting selections. Buttons are reported as `unverified`: dispatch isn't proof of the effect. A batch isn't a transaction; check `sent`, `skipped`, `failed`, `not_attempted` and `unverified` before deciding what to do next. Use a fresh read for another page or after a form changes.

### From the command line

```bash
jevdrive run "The Bluetooth page is open in System Settings" --app "System Settings"
jevdrive run "The AbortController reference is open" --url https://developer.mozilla.org/en-US/ \
  --input AbortController --expect-url https://developer.mozilla.org/en-US/docs/Web/API/AbortController
jevdrive run "Submit the signup form" --app Brave --browser mine --url https://example.com/signup \
  --fill "Name=Ada Lovelace" --fill "Email=ada@example.com"
```

`--fill "Field=text"` types the text straight into the visible field with that name, without asking Jev; `--input` leaves the choice of field to Jev. In your own browser, `--url` opens a new tab; add `--tab current` to load it in the tab you're on instead.

Every command prints JSON.

### From code

```ts
import { runTask, close } from "jevdrive";

const result = await runTask({ app: "Finder", goal: "The Downloads folder is open" });
console.log(result.status, result.final_view);
await close();
```

## Results

- `done`: the UI matched the `success` check you gave (an exact window title or page URL).
- `unverified`: Jev judged the goal complete; `final_view` shows what's on screen so the agent can confirm without looking again. Also returned when your success check matched but some of your `inputs` were never typed (`inputs_unused`), for example a form that submitted with an empty field.
- `handoff`: Jev stopped (it needs text, is unsure, or made no progress). The result says why, what it saw and what it was considering; `resume` continues on the same window.

## Good goals

Describe the end state, not the clicks: "The gym playlist is open in Spotify", not "click Home, then gym". Pass text the task needs as `inputs` (search terms, form values), with a `field` name when you know which field it goes in. Jev never makes up text; it only chooses where to type yours.

## Safety

- Jev clicks without asking. Give it goals the user actually asked for; do anything destructive (deleting, sending, buying) yourself or confirm first.
- One run per app at a time.
- Don't pass passwords as `inputs`: they go to Jev and the run log. For `resume`, `type.secret` types without sending the result to Jev, but command-line arguments can still show up in your shell history.
- Browser runs use a fresh, throwaway profile unless you choose your own browser. In your own browser, a run with a URL opens its own new tab and works only there, even if the same page is already open in another tab. Only `tab: "current"` (`--tab current`) loads the URL in the tab you're on.
- Runs are logged locally in `~/.jevdrive/runs/` (`jevdrive clean` removes old ones).

## Troubleshooting

`jevdrive setup` is safe to re-run and says what's missing. Common snags:

- **`npm install -g` fails with `EACCES`**: npm can't write to the system Node's folder. Use a Node version manager ([nvm](https://github.com/nvm-sh/nvm), fnm) or Bun (`bun add -g jevdrive`) instead of `sudo`.
- **"No TypeSafe API key" or "rejected"**: get a key at [typesafe.ai](https://typesafe.ai), then run `jevdrive setup` (or set `TYPESAFE_API_KEY`).
- **Clicks do nothing, or "permission" errors**: the driver needs Accessibility and Screen Recording. Open System Settings › Privacy & Security and turn both on for **Poltergeist** (or CuaDriver, if you use Cua's own build), then re-run `jevdrive setup`.
- **Intel Mac**: Poltergeist is Apple Silicon only, and jevdrive hasn't been tested on Intel. `setup` offers Cua's official installer instead.
- **Your browser: "Allow remote debugging?"**: click Allow. It asks once per connection. If you missed it, run the task again.
- **Your browser: "access was blocked" (macOS 27+)**: click Manage in the notification (or System Settings › Privacy & Security) and turn your browser on for Poltergeist. This allows only that browser's folder, not Full Disk Access. Then run `jevdrive setup --browser <name>` to restart the daemon.
- **Your agent doesn't see jevdrive**: restart it after setup (quit and reopen ChatGPT desktop). Check with `claude mcp list` or `codex mcp list`.
- **Safari or Firefox**: not supported for page work yet; use Chrome, Brave, Edge, Chromium, Vivaldi or Opera.
- **Something else**: open an [issue](https://github.com/awesamarth/jevdrive/issues) with the output of `jevdrive setup --dry-run` and the run's `run_dir` (it has `run.json` and `steps.jsonl`, the step-by-step log). Run logs can contain page text; check before sharing.

## How it works

Each step, jevdrive reads the window through Cua Driver (accessibility tree, or a semantic snapshot of the browser page), turns it into a list of actions, and asks Jev two questions in one request: which action comes next, and whether the goal is already reached. It performs the chosen action and reads the result in the same Cua call. In native apps, long lists scroll to items that aren't on screen yet, and when nothing in the window fits, Jev can use the app's menu bar (File > New Folder, for example). When an app exposes nothing to click (Spotify, for example), Jev picks a point on a screenshot instead. Drag and drop isn't supported yet.

Built on [Cua Driver](https://github.com/trycua/cua) and [TypeSafe Jev](https://typesafe.ai).

## License

MIT
