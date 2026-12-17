# jevdrive voice

Talk, and the work starts while you're still talking. `jevdrive voice` takes a live transcript, has a model of your choice turn it into commands as the words come in, and runs each command as soon as it is complete: open an app, navigate a browser tab, click and type in the current window (Jev picks each click), press keys, or answer out loud.

It is the engine behind [ultraclicky](https://github.com/awesamarth/ultraclicky), a fork of Farza's Clicky. Any app can use it.

## Try it from a terminal

```sh
jevdrive voice --say "open calculator and then multiply twelve by thirty four"
```

`--say` speaks the text word by word (2.5 words a second, `--wps` to change), then lets go, and prints what happens with timings. `...` in the text is a pause with the key still held. `--typed` sends it all at once. `--json` prints the raw events.

## Connect a model

The model turns speech into commands. It reads the conversation so far, the live transcript and a short description of what's on screen (the front window's title, the current tab, results of its commands); clicks are chosen by Jev. It knows what it is: its model, the app it runs in, and how it sees and acts, so it can answer questions about itself.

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
- While you're still talking, the model also drafts the instruction you're in the middle of. When you pause (0.7 s without new words, key still held) or let go on exactly those words, the draft runs without waiting for another model call. So "open Brave … go to YouTube … search for cats", with pauses, acts at each pause.
- Replies wait until you pause or let go.
- Reflexes act before the model answers. "Open <app>" (or launch, switch to, go to) opens the app the moment its name is said, for any installed app. When the words just said name something clickable in the window being worked on ("… go to the displays page"), Jev decides in one step, from the window itself, whether to click it now; it acts only when sure. The model is told what the reflexes did.
- On an HTTPS page with a clearly labelled search field, a simple “search for …” can run locally at pause or release. The exact words come from the transcript. Voice checks the selected page and resolves the field again before typing. Compound requests and corrections still go to the planner. For a search-only command, a changed title containing the query can establish completion without another click or scroll.
- A site opens in a new tab by default. Say “open example.com in the same tab” to navigate the selected tab instead. This uses Cua's browser navigation, not a page search field. If the tab can't be identified or navigation is refused, Clicky stops rather than opening another tab.
- A `task` runs jevdrive's normal loop on the current window or tab: Jev picks each click from the accessibility tree, and the task stops when its goal (an end state) is reached. Text that has to be typed always comes from your words, never from Jev.
- Voice is attended: the window being worked on comes to the front.
- If a command fails, voice stops that plan and reports the failure. It does not ask the model to retry the request on whatever tab is now selected.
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
| `reflex` | a reflex fired before the model: `kind` `app` (with `app`), `click` (with `label`), or `search` (at pause or release) |
| `plan`, `plan_call`, `error` | timings and problems |

Every message in and out is also appended, with the time, to `~/.jevdrive/voice.log`.

The app can tell the model what it is running in with the environment variable `JEVDRIVE_VOICE_HOST` (for example "ultraclicky 1.0, a fork of Farza's Clicky that lives next to the user's cursor; replies show in a bubble"). The model's own name, the time and the macOS version are added by jevdrive.
