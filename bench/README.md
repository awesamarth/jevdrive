# GUI benchmark

**Reauthorized Nov 26** (Codex arms only; Claude arms later). Keep all earlier results; new batches go in new folders.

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

**Notion is retired from the suite.** The partial run is kept at `~/.jevdrive/benchmarks/20261123T190105Z-astra-notion/`. Its reset wasn't reproducible, even with a foreground fallback. Keep the traces for debugging, not for aggregate benchmark claims.

## Measurement rules

- Reset and verify the starting UI before each sample. Rotate arm order. Take one Codex turn with the same task prompt and reasoning effort. End-to-end wall time starts before the Codex process starts and ends when it exits; reset and independent final UI read are out of band. Keep startup, model, retries and handoffs in the timed interval.
- Grade the actual window, not the agent's claim. For Calculator, require both the result and the completed expression; typing the answer alone fails.
- The shell, other MCP servers and web search are disabled. Allow only Codex's read-only MCP resource discovery in addition to the assigned server. Codex configuration and raw tool events are saved per sample. A native-pipe error, MCP approval denial, or cross-arm tool call is an invalid attempt, not a task failure. A valid run with wrong final UI is a failure. A timed-out attempt is reported separately and stops the batch for inspection.
- Report raw wall times, median/p90 over all valid attempts and over passes, and independent pass counts. At five repeats, nearest-rank p90 is the maximum. Report Codex input, cached input and output tokens, plus Jev tokens, handoffs and retries where available. The direct arm uses Cua's default cursor unless its agent turns it off; jevdrive turns its cursor off by default. The latency comparison is of the tool modes as used, not a microbenchmark of model inference.
- Use OpenAI Standard API list pricing, not a subscription invoice. Keep raw tokens regardless of price availability. Leave a total estimate blank when vision pricing is unverified or aggregate usage cannot rule out long-context rates.

## Task sheet

Calculator is complete. To run the Chrome row, ensure no existing Chrome instance is running and pass `chrome-wikipedia-abacus` as the task ID. The runner launches one signed-out, driver-owned Chrome with a single tab and retains that exact tab for resets and grading. `--preflight` checks the fixture and jevdrive's binding without a scored run. For a real run, the OpenAI arm goes first so a tool access failure is discovered before spending the rest of the batch. The user's Brave is not part of this task.

| Task | Reset/baseline | Independent pass condition | Status |
|---|---|---|---|
| Calculator: `7 + 6` | Basic mode, display `0`, no previous expression | Display `13` and completed `7+6` | Runnable |
| Clock: show Stopwatch | World Clock tab | Stopwatch selected; don't start it | Reset/grader to validate |
| System Settings: open Appearance | A fixed non-Appearance pane | Appearance pane visible; no settings changed | Reset/grader to validate |
| Finder: open `Archive` (`finder-open-archive`) | Fresh fixture folder and window per sample, at its root | Same window titled Archive and showing the marker folder; fixture windows closed after grading | Runnable |
| Dedicated Chrome: local atlas → Fjord (`chrome-explore-fjord`) | Home page of a local 6-page link site in the fixture tab | Original tab at `/fjord`, title Fjord | Runnable |
| Spotify: open `gym` | Liked Songs open, playback paused | `gym` playlist heading visible, playback not started | Validate repeatable reset; independent screenshot grading |
| Dedicated Chrome: Calculator article → Abacus article | Start at the top of Calculator in the one signed-out fixture tab | Original tab displays the Abacus URL and title; inspect traces for direct-URL shortcuts | Runnable with fixture preflight |
| Existing-profile Brave | Only an agreed public test tab in the user's running browser | Same task final page; no interaction with personal tabs | Separate results; report unsupported arms instead of switching browsers |
