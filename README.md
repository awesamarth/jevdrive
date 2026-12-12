# jevdrive

**Cheap, fast computer use for agents.** Your agent gives jevdrive a goal ("open the Bluetooth page in System Settings", "find the AbortController reference on MDN"), and jevdrive does the clicking. [TypeSafe](https://typesafe.ai)'s Jev model picks each step in about half a second for a fraction of a cent; [Cua Driver](https://cua.ai/docs/cua-driver) performs it in the background through the app's accessibility tree or the browser page. The agent only steps back in when it's needed: to supply text, or when Jev is unsure.

> **Alpha.** macOS only so far. Expect rough edges; issues welcome.

## Why

An agent that operates a GUI itself reads the screen, thinks, clicks, and repeats, paying a full model turn per click. jevdrive turns a click-heavy task into one tool call. In small matched spot checks (same agent, same tasks, only the GUI tool changed; each outcome verified in the app):

| Task | jevdrive | ChatGPT Computer Use | Cua Driver, used directly |
|---|---|---|---|
| Wikipedia: follow a link in a named section | **42.9 s · $0.058** | 54.2 s · $0.485 | 60.1 s · $0.279 |
| Finder: open a folder inside another | **22.0 s · $0.137** | 26.9 s · $0.238 | 34.6 s · $0.201 |
| Finder: open a folder 6 levels deep | **33.3 s · $0.179** | 40.9 s · $0.232 | 37.7 s · $0.181 |
| Calculator: 7 + 6 (5 runs each) | 29.2 s · **$0.147** | **28.2 s** · $0.208 | 36.1 s · $0.278 |

Agent: Codex with `gpt-6.2-astra`, medium reasoning. Times are end to end, including the agent's own thinking; cost is the estimated API list price for the agent plus Jev. Jev's own share is usually under $0.001 per task. These are a handful of runs on one Mac, not a benchmark.

## Install

Requires macOS, Node.js 22+ (or Bun), and a [TypeSafe API key](https://typesafe.ai).

```bash
npm install -g jevdrive
jevdrive setup
```

`setup` installs or checks [Cua Driver](https://cua.ai/docs/cua-driver) (showing you the official install command first), walks you through its macOS permissions, saves your TypeSafe key to `~/.jevdrive/config.json`, and registers the jevdrive MCP server with the agents it finds (Claude Code, Codex / ChatGPT desktop, Pi), along with a skill that tells them when to use it. It's safe to re-run; `--dry-run` shows what it would change.

To let jevdrive use your own browser and its logins, run `jevdrive setup --own-browser`. On macOS 27 and later, the first run on your browser can show an "access was blocked" notification for CuaDriver: click Manage, turn your browser on (this allows only that browser's folder, not Full Disk Access), then run `jevdrive setup --own-browser` again to restart the daemon.

## Use it

### From an agent (MCP)

Once set up, ask your agent to do a GUI task. It calls:

- `run_task`: one goal in one app or browser tab.
- `run_tasks`: several independent tasks at once, in different apps.
- `resume`: continue after a handoff (for example, with text to type).
- `status`, `stop`.

### From the command line

```bash
jevdrive run "The Bluetooth page is open in System Settings" --app "System Settings"
jevdrive run "The AbortController reference is open" --url https://developer.mozilla.org/en-US/ \
  --input AbortController --expect-url https://developer.mozilla.org/en-US/docs/Web/API/AbortController
```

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
- `unverified`: Jev judged the goal complete; `final_view` shows what's on screen so the agent can confirm without looking again.
- `handoff`: Jev stopped (it needs text, is unsure, or made no progress). The result says why, what it saw and what it was considering; `resume` continues on the same window.

## Good goals

Describe the end state, not the clicks: "The gym playlist is open in Spotify", not "click Home, then gym". Pass text the task needs as `inputs` (search terms, form values). Jev never makes up text; it only chooses where to type yours.

## Safety

- Jev clicks without asking. Give it goals the user actually asked for; do anything destructive (deleting, sending, buying) yourself or confirm first.
- One run per app at a time.
- Don't pass passwords as `inputs`: they go to Jev and the run log. For `resume`, `type.secret` types without sending the result to Jev, but command-line arguments can still show up in your shell history.
- Browser runs use a fresh, throwaway profile unless you choose your own browser.
- Runs are logged locally in `~/.jevdrive/runs/` (`jevdrive clean` removes old ones).

## How it works

Each step, jevdrive reads the window through Cua Driver (accessibility tree, or a semantic snapshot of the browser page), turns it into a list of actions, and asks Jev two questions in one request: which action comes next, and whether the goal is already reached. It performs the chosen action and reads the result in the same Cua call. When an app exposes nothing to click (Spotify, for example), Jev picks a point on a screenshot instead.

Built on [Cua Driver](https://github.com/trycua/cua) and [TypeSafe Jev](https://typesafe.ai).

## License

MIT
