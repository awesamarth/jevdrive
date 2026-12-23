// Reflexes: act on a word the moment it is said, without waiting for the brain (a cloud model, ~1.5 s
// per call). Apps and clicks are checked on every partial; literal searches wait for a pause:
//
//   app    "[can you] open|launch|switch to|go to [the|my] <installed app>": the app opens at its name.
//   click  the word just said ends the name of something clickable in the front window, and the clause
//          being spoken names all of it ("... go to the displays page"): one Jev step decides, from
//          the window itself, whether that click is what the user means (high confidence only).
//
//   search  only an explicit, self-contained query on a page with a known search field. Leave
//           corrections, site selection and compound requests to the brain.

/**
 * A browser command said on its own: the whole segment up to a pause is exactly one of these (a polite
 * prefix or "please" aside). Anything around it ("why did you go back", "go back to the email and reply")
 * is not a quick command: the brain gets it. No LLM: runs at the pause, ~0.1 s instead of ~1.5–2 s.
 * Keys are browser-wide shortcuts (cmd/ctrl), which act wherever focus is; never a plain letter.
 */
const QUICK: [RegExp, QuickCommand][] = [
  [/^(?:go )?back$/, { keys: "cmd+[", what: "went back" }],
  [/^(?:go )?forward$/, { keys: "cmd+]", what: "went forward" }],
  [/^(?:reload|refresh)(?: (?:the|this) page)?$/, { keys: "cmd+r", what: "reloaded the page" }],
  [/^(?:open )?(?:a )?new tab$/, { keys: "cmd+t", what: "opened a new tab" }],
  [/^close (?:(?:this|the|that) )?tab$/, { keys: "cmd+w", what: "closed the tab" }],
  [/^(?:go to )?(?:the )?next tab$/, { keys: "ctrl+tab", what: "switched to the next tab" }],
  [/^(?:go to )?(?:the )?previous tab$/, { keys: "ctrl+shift+tab", what: "switched to the previous tab" }],
  [/^close (?:the |this |that )?(?:pop ?up|popup|menu|dialog)$/, { keys: "escape", what: "closed the popup" }],
  [/^scroll down$/, { keys: "pagedown", what: "scrolled down" }],
  [/^scroll up$/, { keys: "pageup", what: "scrolled up" }],
  [/^pause(?: (?:the|this|that) video)?$/, { click: "Pause", what: "paused the video" }],
  [/^(?:play|resume)(?: (?:the|this|that) video)?$/, { click: "Play", what: "played the video" }],
];
export interface QuickCommand { keys?: string; click?: string; what: string }

export function quickCommand(segment: string): QuickCommand | undefined {
  let w = norm(segment).replace(/^(?:(?:okay|ok|now|and|then|please|hey|yo)\s+)*/, "")
    .replace(/^(?:can|could|would|will) you\s+(?:please\s+)?/, "")
    .replace(/(?:\s+(?:please|now|again))+$/, "");
  return QUICK.find(([re]) => re.test(w))?.[1];
}

export function literalSearch(text: string): string | undefined {
  const q = /^(?:please +)?search +(?:for +)?([\p{L}\p{N}][\p{L}\p{N} '’-]*?)[.?!]?$/iu.exec(text.trim())?.[1]?.trim();
  if (!q || /\b(?:and|or|then|also|but|not|no|don['’]?t|never|instead|rather|actually|sorry|oops|wait|cancel|stop|please|i mean|never mind|on|in|using|with|for|it|that|this|again|search|open|click|play|show|tell|send|type|find|summari[sz]e)\b/i.test(q)) return;
  if (/\b(?:the|a|an|to|of|about|at|by)$/i.test(q)) return;
  return q;
}

/** Only a changed results title containing the complete query counts, not an input echo. */
export function searchResult(before: string, after: string, query: string): boolean {
  const q = norm(query);
  return !!q && norm(before) !== norm(after) && (` ${norm(after)} `).includes(` ${q} `);
}

export const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const tokens = (s: string) => norm(s).split(" ").filter(Boolean);

const VERBS = ["open", "open up", "launch", "start", "switch to", "go to", "bring up", "pull up", "show me", "jump to", "khol", "kholo"]
  .map((v) => v.split(" "));
const ARTICLES = new Set(["the", "my", "a"]);
/** Words that end a clause: what comes after is a new instruction. */
const CONNECTIVES = new Set(["and", "then", "also", "phir", "fir", "aur"]);
/** A clause about typing needs its text: that is the brain's job. */
const TYPING = new Set(["search", "type", "write", "enter", "fill", "say", "send", "reply", "message", "email"]);
/** Too common to name a control on their own. */
const STOP = new Set(["the", "a", "an", "to", "of", "on", "in", "for", "and", "my", "me", "it", "is", "this", "that", "page", "go", "open", "click", "tap", "press"]);

export interface AppEntry { name: string; bundle_id?: string }

/** Ways an app is said: its full name; without a generic last word ("Brave Browser" -> "brave"); its
 * last word, when no other app shares it ("Google Chrome" -> "chrome", "System Settings" -> "settings"). */
export function appAliases(apps: AppEntry[]): Map<string, string> {
  const full = new Map<string, string>();
  const tail = new Map<string, string | null>();
  for (const a of apps) {
    const t = tokens(a.name.replace(/\.app$/i, ""));
    if (!t.length) continue;
    full.set(t.join(" "), a.name);
    if (t.length > 1 && /^(browser|app)$/.test(t.at(-1)!)) full.set(t.slice(0, -1).join(" "), a.name);
    const last = t.at(-1)!;
    if (t.length > 1 && last.length >= 4 && t[0] !== "uninstall" && !/^(browser|app|pro|studio|desktop)$/.test(last)) {
      tail.set(last, tail.has(last) && tail.get(last) !== a.name ? null : a.name);
    }
  }
  for (const [k, v] of tail) if (v && !full.has(k)) full.set(k, v);
  return full;
}

/** The app named by an open verb that ends exactly at the last word, if any. */
export function appAt(words: string[], aliases: Map<string, string>): string | undefined {
  for (let start = Math.max(0, words.length - 4); start < words.length; start++) {
    const name = words.slice(start).join(" ");
    const app = aliases.get(name);
    if (!app) continue;
    let i = start;
    while (i > 0 && ARTICLES.has(words[i - 1]!)) i--;
    if (VERBS.some((v) => v.length <= i && v.every((w, k) => words[i - v.length + k] === w))) return app;
  }
  return undefined;
}

/** The clause being spoken: the words since the last connective. */
export function clause(words: string[]): string[] {
  let i = words.length;
  while (i > 0 && !CONNECTIVES.has(words[i - 1]!)) i--;
  return words.slice(i);
}

/** A clickable label the clause names in full, ending at its last word (undefined if none, or several). */
/** What a control is called after its name ("the history section", "the sound tab"). */
const UI_NOUNS = new Set(["section", "tab", "button", "menu", "link", "option", "panel", "pane", "screen", "page", "item"]);

export function namedControl(clauseWords: string[], labels: string[]): string | undefined {
  if (clauseWords.some((w) => TYPING.has(w))) return undefined;
  const words = UI_NOUNS.has(clauseWords.at(-1) ?? "") ? clauseWords.slice(0, -1) : clauseWords;
  const last = words.at(-1);
  if (!last || STOP.has(last)) return undefined;
  const hits = new Set<string>();
  for (const label of labels) {
    const t = tokens(label);
    if (!t.length || t.length > 4 || t.length > words.length || t.at(-1) !== last) continue;
    if (t.length === 1 && last === "you" && /^(can|could|would|will)$/.test(words.at(-2) ?? "")) continue;
    // Match the full label as spoken, not a bag of keywords ("can you" ≠ "For you").
    if (!t.every((w, i) => words[words.length - t.length + i] === w)) continue;
    hits.add(label);
  }
  return hits.size === 1 ? [...hits][0] : undefined;
}

export const words = tokens;
