# jevdrive voice

Talk, and the work starts while you're still talking. `jevdrive voice` takes a live transcript, has a model of your choice turn it into commands as the words come in, and runs each command as soon as it is complete: open an app, open a site in a new tab, click and type in the current window (Jev picks each click), press keys, or answer out loud.

It is the engine behind [Clicky that clicks](https://github.com/awesamarth/clicky), a fork of Farza's Clicky. Any app can use it.

## Try it from a terminal

```sh
jevdrive voice --say "open calculator and then multiply twelve by thirty four"
```

`--say` speaks the text word by word (2.5 words a second, `--wps` to change), then lets go, and prints what happens with timings. `--typed` sends it all at once. `--json` prints the raw events.

## Connect a model

The model turns speech into commands. It only reads the transcript and a short description of what's on screen (the front window's title, the current tab, results of earlier commands); clicks are chosen by Jev.

- **Your ChatGPT plan:** `jevdrive voice login` (Sign in with ChatGPT). Default model `gpt-6.1-terra`.
- **A key**, in `~/.jevdrive/config.json`:

```json
{
  "voice": {
    "brain": { "provider": "openai", "model": "gpt-6.1-terra", "api_key": "sk-..." }
  }
}
```

`provider` is `openai` (Responses API), `anthropic`, or `compatible` (any OpenAI-compatible `/chat/completions`: OpenRouter, Gemini, Groq, Ollama; set `base_url`). Instead of `api_key`, `api_key_cmd` runs a command that prints the key. Environment variables `JEVDRIVE_BRAIN_PROVIDER`, `_MODEL`, `_BASE_URL`, `_API_KEY`, `_API_KEY_CMD`, `_EFFORT` override the file.

A faster model makes the last command start sooner after you stop talking. Earlier commands already run while you talk.

## How it works

- The transcript is planned as it grows. A brain call starts when a new instruction begins ("... and then") and every half second otherwise, up to two at a time. Each finished command is run at once; commands that build on each other run in order.
- While you're still talking, the model also drafts the instruction you're in the middle of. If you stop with exactly those words, the draft runs without waiting for another model call.
- A `task` runs jevdrive's normal loop on the current window or tab: Jev picks each click from the accessibility tree, and the task stops when its goal (an end state) is reached. Text that has to be typed always comes from your words, never from Jev.
- Voice is attended: the window being worked on comes to the front.
- If a command fails, later ones that built on it are dropped and the model gets one chance to fix it or tell you what went wrong.
- "Stop", "cancel" or a correction ("no, in Brave") stops running and queued work.

## Protocol (for apps)

`jevdrive voice` with no arguments reads and writes one JSON object per line on stdin/stdout. Stdio, not a port: nothing else on the machine can reach it.

In:

| Message | When |
|---|---|
| `{"type":"begin"}` | push-to-talk pressed |
| `{"type":"partial","text":"..."}` | the live transcript so far |
| `{"type":"final","text":"..."}` | push-to-talk released (`text` optional: the last partial) |
| `{"type":"text","text":"..."}` | a typed request |
| `{"type":"cancel"}` | stop everything |

Out (every event has `t`, ms since the request began):

| Event | Meaning |
|---|---|
| `ready` | started; `brain` names the model |
| `heard` | the final transcript |
| `command` | a planned command `{id, cmd}`; `cmd.op` is `app`, `url`, `task`, `keys`, `say` or `stop` |
| `start` / `done` | a command began / ended (`status`: `done`, `failed`, `stopped`; `note`) |
| `point` | about to act on an element: `label`, `kind`, `frame` (screen points, top-left origin of the main display) |
| `step` | what the last action did |
| `say` | something to say out loud |
| `idle` | no work left |
| `planned` | everything said in a request has been planned (`commands`: how many) |
| `plan`, `plan_call`, `error` | timings and problems |
