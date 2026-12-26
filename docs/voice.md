# jevdrive voice

Talk, and the work starts while you're still talking. `jevdrive voice` takes a live transcript, has a model of your choice turn it into commands as the words come in, and runs each command as soon as it is complete: open an app, navigate a browser tab, click and type in the current window (Jev picks each click), press keys, or answer out loud.

It is the engine behind [ultraclicky](https://github.com/awesamarth/ultraclicky), a fork of Farza's Clicky. Any app can use it.

## Try it from a terminal

```sh
jevdrive voice --say "open calculator and then multiply twelve by thirty four"
```

`--say` speaks the text word by word (2.5 words a second, `--wps` to change), then lets go, and prints what happens with timings. `...` in the text is a pause with the key still held. `--typed` sends it all at once. `--json` prints the raw events.

## Connect a model

The model turns speech into commands. It reads the conversation so far, what you said since its last plan and a short description of what's on screen (the front window's title, the current tab, results of its commands); clicks are chosen by Jev. It can ask for a screenshot of the window when it needs to see something. It knows what it is: its model, the app it runs in, and how it sees and acts, so it can answer questions about itself.

**Your ChatGPT plan** (the default): `jevdrive voice login` (Sign in with ChatGPT). Model `gpt-6.1-terra`, nothing to pay per call.

**Choose from the command line** (or in ultraclicky's panel, which does the same):

```sh
jevdrive voice models openrouter          # the models a provider offers, fetched from the provider
jevdrive voice key openrouter             # paste the key; it is saved in the macOS Keychain
jevdrive voice use openrouter google/gemini-helium
jevdrive voice use custom qwen3:8b --base-url http://127.0.0.1:11434/v1
jevdrive voice use chatgpt gpt-6.1-terra  # back to your ChatGPT plan
```

The model in use, the prompt and the other settings are files in `~/.ultraclicky` (`settings.json`, `SYSTEM.md`, `APPEND_SYSTEM.md`): edit them, use the commands above, or say "change your model to Haiku". `jevdrive voice prompt` prints the built-in prompt that `SYSTEM.md` replaces.

Kinds: `chatgpt` (your plan, after `jevdrive voice login`), `openai`, `anthropic`, `openrouter` (an API key in the Keychain) and `custom` (any OpenAI-compatible server: Ollama, LM Studio, Groq, Gemini; key optional). Keys are saved in the login keychain under the service `jevdrive`. Switching kinds keeps each kind's last settings, so switching back restores them.

**Or edit** `~/.jevdrive/config.json` under `voice.brain` yourself. Some examples:

OpenRouter (one key, many models; here Gemini Helium):

```json
{ "voice": { "brain": {
  "provider": "compatible", "base_url": "https://openrouter.ai/api/v1", "model": "google/gemini-helium",
  "api_key_cmd": "cat ~/.config/openrouter/api-key", "effort": "low",
  "extra": { "provider": { "sort": "latency" } }
} } }
```

An OpenAI or Anthropic key:

```json
{ "voice": { "brain": { "provider": "openai", "model": "gpt-6.1-terra", "api_key_cmd": "cat ~/.config/openai/api-key" } } }
{ "voice": { "brain": { "provider": "anthropic", "model": "claude-haiku-5-5", "api_key_cmd": "cat ~/.config/anthropic/api-key" } } }
```

A model on your Mac (Ollama, LM Studio, llama.cpp server; no key):

```json
{ "voice": { "brain": { "provider": "compatible", "base_url": "http://127.0.0.1:11434/v1", "model": "qwen3:8b" } } }
```

Fields:

| Field | Meaning |
|---|---|
| `provider` | `openai` (Responses API), `anthropic` (Messages API) or `compatible` (any OpenAI-compatible `/chat/completions`: OpenRouter, Gemini, Groq, Ollama) |
| `model` | the model id at that provider |
| `base_url` | the API's address (needed for `compatible`) |
| `api_key_cmd` | a command that prints the key, run when needed (keeps the key out of the file). Or `api_key` with the key itself |
| `keychain` | the name of a key saved with `jevdrive voice key <name>` (`openai`, `anthropic`, `openrouter`, `custom`) |
| `effort` | reasoning effort, for models that have it (`low` is a good start) |
| `service_tier` | `openai` only: `priority` is OpenAI's Fast mode. Off by default. With the ChatGPT plan, turn it on with `"fast": true` in `~/.ultraclicky/settings.json` or by saying "turn on fast mode"; it uses the plan's allowance about 2.5 times as fast. With an API key it costs more per call |
| `extra` | extra request fields sent as they are (OpenRouter's `provider` routing, for example) |

Environment variables `JEVDRIVE_BRAIN_PROVIDER`, `_MODEL`, `_BASE_URL`, `_API_KEY`, `_API_KEY_CMD`, `_EFFORT` override the file for one run.

**Speed.** What you wait for after you stop talking is mostly one model call, so a fast model matters. Measured on the same requests (Dec 20, median from the end of speech to the last command): `gpt-6.1-terra` 1.8–2.0 s, Gemini Helium on OpenRouter 1.5–1.7 s. A model that sits idle can be slow to answer its first call (terra: 4.9 s after 30 minutes idle; a local model that was unloaded has to load again), so when you press the key after 4 minutes or more of quiet, voice sends the model a tiny request right away, while you talk. That brought terra's first call down to 1.2–1.3 s. It is sent at most once per quiet stretch, capped at a few tokens and cut off after 15 s, so an accidental press costs almost nothing.

## How it works

- Commands run at each pause, not at the end: when you pause (0.7 s without new words, key still held) or let go, the model plans the words said since its last plan. It starts planning a little earlier, on words that have stopped changing, so a pause usually finds its plan ready. So "open Brave … go to YouTube … search for cats", with pauses, acts at each pause.
- An instruction that could still change ("go to settings" before "… YouTube settings") waits for what follows; if nothing follows, it runs 2 s after your last word.
- Speech engines that report pauses themselves (Hex) mark each one, and the model plans right then.
- Reflexes act before the model answers. "Open <app>" (or launch, switch to, go to) opens the app the moment its name is said, for any installed app. In a browser, a few commands said on their own run at the pause without the model: back, forward, reload, new tab, close the tab, next or previous tab, close the popup, scroll up or down, pause or play the video. The model is told what the reflexes did.
- On an HTTPS page with a clearly labelled search field, a simple "search for …" can run locally at pause or release. The exact words come from the transcript. Voice checks the selected page and resolves the field again before typing. Compound requests and corrections still go to the model.
- A site opens in a new tab by default. Say "open example.com in the same tab" to navigate the selected tab instead. If the tab can't be identified or navigation is refused, voice stops rather than opening another tab.
- A `task` runs jevdrive's normal loop on the current window or tab: Jev picks each click from the accessibility tree (in a browser, the page and the bookmarks bar), and the task stops when its goal is reached. Text that has to be typed always comes from your words, never from Jev.
- Questions about the screen ("what does it say", "who is this") are answered from a screenshot of the window together with its text. A person is named only from names shown with them (a title, a channel, a caption), never from their face.
- In Mac apps whose content is drawn rather than described to accessibility (video editors, canvases), the model can look at a screenshot and click or drag at a point on it. A task that can't find what to press hands over to the model once, with a screenshot.
- Voice works in the window you're watching: it comes to the front, and in Mac apps clicks and keys are real input there. (Agents using jevdrive through the CLI or MCP stay fully in the background.)
- If a command fails, voice stops that plan and tells you in plain words. It does not retry the request on whatever tab is now selected.
- "Stop", "cancel" or a correction ("no, in Brave") stops running and queued work.

## Protocol (for apps)

`jevdrive voice` with no arguments reads and writes one JSON object per line on stdin/stdout. Stdio, not a port: nothing else on the machine can reach it.

In:

| Message | When |
|---|---|
| `{"type":"begin"}` | push-to-talk pressed |
| `{"type":"partial","text":"..."}` | the live transcript so far. `"marks":true`: this speech engine reports pauses itself; `"pause":true`: the user just paused (plan now) |
| `{"type":"final","text":"..."}` | push-to-talk released (`text` optional: the last partial) |
| `{"type":"text","text":"..."}` | a typed request |
| `{"type":"cancel"}` | stop everything |
| `{"type":"brain_get"}` | answered with `brain`: `kind`, `model`, `base_url`, `label`, `keys` (which kinds have a saved key), `chatgpt` (who is signed in), `custom_base_url` |
| `{"type":"models","kind":"..."}` | answered with `models`: `[{id, name, image}]` from the provider (`image`: it can see screenshots), or `error`. Fetched once per start; `"refresh":true` fetches again; `"base_url"` for `custom` |
| `{"type":"brain_set","kind":"...","model":"..."}` | switch the brain now (`base_url` for `custom`); answered with `brain` |
| `{"type":"key_set","name":"...","key":"..."}` | save a key in the Keychain (never written to the log); answered with `brain` |
| `{"type":"settings_set","settings":{"textSize":16}}` | change `~/.ultraclicky/settings.json`; answered with `settings` (also sent at start and whenever the file changes) |
| `{"type":"edit_file","file":"prompt"}` | open `SYSTEM.md` (made from the built-in prompt if there is none) or, with `"settings"`, `settings.json` in the text editor |
| `{"type":"login"}` | Sign in with ChatGPT in the browser; answered with `login` (`ok`, `email` or `error`) and `brain` |

Out (every event has `t`, ms since the request began):

| Event | Meaning |
|---|---|
| `ready` | started; `brain` names the model |
| `heard` | the final transcript |
| `command` | a planned command `{id, cmd}`; `cmd.op` is `app`, `quit`, `url`, `task`, `keys`, `mac`, `ask`, `look`, `click_at`, `drag`, `draw`, `say`, `self` (change its own settings) or `stop` |
| `start` / `done` | a command began / ended (`status`: `done`, `failed`, `stopped`; `note`) |
| `point` | about to act on an element: `label`, `kind`, `frame` (screen points, top-left origin of the main display) |
| `drew` | a shape or edit drawn on a canvas page: its `steps`, and the `problem` if it stopped |
| `step` | what the last action did |
| `say` | something to say out loud |
| `idle` | no work left |
| `planned` | everything said in a request has been planned (`commands`: how many) |
| `reflex` | a reflex fired before the model: `kind` `app` (with `app`) or `quick` (with `cmd`) |
| `covered` | a planned `cmd` that a reflex had already done for the same words, so it isn't run again |
| `plan`, `plan_call`, `error` | timings and problems |
| `settings` | every setting in force: `provider`, `model`, `effort`, `speech`, `speakReplies`, `textSize`, `alwaysShow`, `shortcut`, `pauseMs` |
| `brain`, `models`, `login`, `brain_error` | answers to the settings messages above |

Every message in and out is also appended, with the time, to `~/.jevdrive/voice.log`.

The app can tell the model what it is running in with the environment variable `JEVDRIVE_VOICE_HOST` (for example "ultraclicky 1.0, a fork of Farza's Clicky that lives next to the user's cursor; replies show in a bubble"). The model's own name, the time and the macOS version are added by jevdrive.
