# GUI benchmark

A batch runs **5 repeats per arm** on one idle macOS desktop. The runner uses Codex with `gpt-6.2-astra`, medium reasoning, and exactly one enabled GUI MCP server per arm: OpenAI `cua_repl`, Cua Driver directly, or jevdrive. Claude is out for this batch. Don't run two batches against the same desktop at once.

## Run and report

With ChatGPT.app running and the target app already approved there, use a fresh absolute output path. Example:

```sh
mkdir -p "$HOME/.jevdrive/benchmarks"
OUT="$HOME/.jevdrive/benchmarks/$(date -u +%Y%m%dT%H%M%SZ)-calculator"
tmux new-session -d -s jev-bench "set -o pipefail; bun bench/run.ts '$OUT' calculator-add 2>&1 | tee '$OUT.log'"
tmux capture-pane -p -t jev-bench
bun bench/report.ts "$OUT/results.jsonl"
```

Supported task IDs are defined in [`tasks.ts`](tasks.ts). To stop after the active sample, create `$OUT/STOP`. After reviewing an interruption, remove that marker if present and run `bun bench/run.ts "$OUT" calculator-add --resume`. Resume skips already-valid repeats and preserves previous attempt logs. Output includes private tool traces, images from tool results or handoffs, and usage. Keep raw output local; don't publish it unreviewed.

On Notion, the fixture breadcrumb can lose its `AXPress` action after `cua_repl`. With the desktop owner's permission to briefly foreground Notion and use visible input, set `JEVDRIVE_BENCH_FOREGROUND_RESET=1` on the runner. Only the unique, capture-bound fixture breadcrumb can be clicked through this fallback; it is outside the timed interval and does not change the benchmarked tools.

## Measurement rules

- Reset and verify the starting UI before each sample. Rotate arm order. Take one Codex turn with the same task prompt and reasoning effort. End-to-end wall time starts before the Codex process starts and ends when it exits; reset and independent final UI read are out of band. Keep startup, model, retries and handoffs in the timed interval.
- Grade the actual window, not the agent's claim. For Calculator, require both the result and the completed expression; typing the answer alone fails. For Notion, require the exact same window on the child page with the child heading; a visible link on the parent is not enough.
- The shell, other MCP servers and web search are disabled. Allow only Codex's read-only MCP resource discovery in addition to the assigned server. Codex configuration and raw tool events are saved per sample. A native-pipe error, MCP approval denial, or cross-arm tool call is an invalid attempt, not a task failure. A valid run with wrong final UI is a failure. A timed-out attempt is reported separately and stops the batch for inspection.
- Report raw wall times, median/p90 over all valid attempts and over passes, and independent pass counts. At five repeats, nearest-rank p90 is the maximum. Report Codex input, cached input and output tokens, plus Jev tokens, handoffs and retries where available. The direct arm uses Cua's default cursor unless its agent turns it off; jevdrive turns its cursor off by default. The latency comparison is of the tool modes as used, not a microbenchmark of model inference.
- Use OpenAI Standard API list pricing, not a subscription invoice. Keep raw tokens regardless of price availability. Leave a total estimate blank when vision pricing is unverified or aggregate usage cannot rule out long-context rates.

## Task sheet

Only the first two rows are implemented in this runner. Verify safe resets and profile targeting before enabling more tasks.

| Task | Reset/baseline | Independent pass condition | Status |
|---|---|---|---|
| Calculator: `7 + 6` | Basic mode, display `0`, no previous expression | Display `13` and completed `7+6` | Runnable |
| Notion: open `smoove off` | One `Jevdrive Testing` fixture tab, sidebar closed, no other tab in the AX tree | Same Notion window displays the `smoove off` heading | Runnable with fixture |
| Clock: show Stopwatch | World Clock tab | Stopwatch selected; don't start it | Reset/grader to validate |
| System Settings: open Appearance | A fixed non-Appearance pane | Appearance pane visible; no settings changed | Reset/grader to validate |
| Finder: open `Archive` | Dedicated fixture folder at its root | Same target window is in `Projects/Archive`; don't touch other files | Check for unrelated Desktop content in observations |
| Spotify: open `gym` | Liked Songs open, playback paused | `gym` playlist heading visible, playback not started | Validate repeatable reset; independent screenshot grading |
| Dedicated Chrome: Calculator article → Abacus article | Same signed-out test profile and public start page for all arms | Abacus article loaded by following the link | Verify all three arms can use the same profile before timing |
| Existing-profile Brave | Only an agreed public test tab in the user's running browser | Same task final page; no interaction with personal tabs | Separate results; report unsupported arms instead of switching browsers |
