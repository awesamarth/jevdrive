---
name: jevdrive
description: Cheap, fast computer use on this Mac. Operate a native app (System Settings, Finder, Calculator, ...) or a browser tab (Chrome, Brave, Edge) toward a goal by handing the click-by-click work to jevdrive, which uses TypeSafe's Jev model to pick each element and Cua Driver to act. Use for click-heavy GUI tasks (navigate settings, menus of buttons, lists, links, pages) instead of reading screenshots or accessibility trees yourself.
---

# jevdrive

jevdrive drives the GUI for you. You give a goal; Jev picks one element per step (~0.3–1 s, a fraction of a cent per task) and Cua Driver clicks or scrolls. You come back in only when Jev stops: it needs text, it is unsure, or it is done.

Use the MCP tools (`run_task`, `resume`, `status`, `stop`) when the jevdrive MCP server is connected. Otherwise use the CLI; every command prints JSON on stdout.

## Start a run

| Target | MCP `run_task` | CLI |
|---|---|---|
| Native app | `{goal, app: "System Settings"}` | `jevdrive run "<goal>" --app "System Settings"` |
| Web page, fresh browser profile (no logins) | `{goal, url}` | `jevdrive run "<goal>" --url https://...` |
| Web page in the user's own browser (logins) | `{goal, app: "Brave", browser: "mine", url?}` | `jevdrive run "<goal>" --app Brave --browser mine [--url ...]` |

Optional: `window` (part of a window title when there are several), `max_steps` (default 12 per call).

Write the goal as the end state, in plain words, not as a list of clicks: "The Bluetooth page is open in System Settings", "Calculator shows the result of 6 + 9". Not "Click Bluetooth" or "Press 6, +, 9, =": Jev decides each step itself and judges "done" by comparing the screen with the end state. With `browser: "mine"` a `url` opens in a new tab; the user's other tabs are left alone.

## Read the result

- `status: "done"`: Jev chose "goal complete". `final_view` is what the window shows now (native: title and visible text; browser: page title, URL, headings). Answer from it; you don't need to read the screen again.
- `status: "handoff"`: Jev stopped. `reason` says why, `next` says what to do, `steps_taken` lists what happened, `top_candidates` shows what Jev was considering, and `screenshot` is the current window.
  - `model_abstained`: usually the next step needs text, or the element is not clickable.
  - `low_confidence`, `no_progress`, `step_budget`, `action_failed`: give guidance, act yourself, or narrow the goal.
- `status: "error"`: read `error`; it says how to fix setup problems.

## Continue after a handoff

Jev never invents text. You supply it:

```json
resume {"run_id": "...", "type": {"text": "Ada Lovelace", "field": "Search Wikipedia", "submit": true}}
```

- `field`: the field's name as shown on screen; omit it when there is one field or the right one is focused.
- `submit: true` presses Enter after typing.
- Prefer asking the user to enter passwords directly. `secret: true` types then hands off permanently: jevdrive does not send the result to Jev or save a screenshot of it. Clear the sensitive UI before starting a new run. CLI arguments can still appear in shell history or process listings.
- `guidance`: a short note for Jev ("the results are open; pick the official site").

CLI: `jevdrive resume <run_id> --type "Ada Lovelace" --field "Search Wikipedia" --submit`.

For native apps you can also act yourself with cua-driver (`run_steps` on `surface.pid` / `surface.window_id`, targeting `top_candidates[].target` role + name), then call `resume`.

## Rules

- Jev clicks without asking you. Only give goals whose outcome the user asked for. If a task involves deleting, sending, buying or paying, confirm with the user first or do that final step yourself.
- One run per app at a time; a second run on the same app returns "busy".
- Prefer jevdrive for long click-heavy flows; for a single obvious click, acting directly may be simpler.
- If a run errors with "Cua Driver daemon is not running" or "No TypeSafe API key", tell the user to run `jevdrive setup`.
- Runs are kept in `~/.jevdrive/runs/<run_id>/`; `jevdrive clean` removes old ones.
