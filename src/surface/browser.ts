// Browser tab surface over Cua's typed browser tools (any Chromium-family browser: Chrome, Brave,
// Edge, ...): get_browser_state semantic_v2 snapshots (visible content ranked first),
// browser_click / browser_pointer scroll / browser_type by page ref.
//
// Modes:
//  - isolated: Cua launches its own throwaway Chromium profile (Chrome, else Edge; or the named
//    browser's executable if it is running). Background, no prompts, no logins. It lives as long
//    as our Cua session (this process; 5 min idle).
//  - mine: the user's running browser with its logins. Needs the daemon started as CuaDriver.app with
//    `--grant existing-profile` (jevdrive setup --own-browser), on macOS 27+ the per-app grant for that
//    browser (System Settings, from the "access was blocked" notification), and the browser asks "Allow remote debugging?"
//    (it comes to the front for that). A given url opens in a NEW tab; the user's tabs are not touched.
import * as cua from "../driver/cua";
import { sleep, write } from "../util/rt";
import { CuaError } from "../driver/cua";
import { parseTree, type Candidate } from "../candidates/tree";
import { PAGE_LOAD_BUDGET_MS, SCROLL_OPTIONS, type ActOutcome, type BrowserMode, type Frame, type Observation, type Surface, type SurfaceRef } from "./types";
import { CHROMIUM_BROWSERS, frontmostRunningBrowser, resolveBrowser, type BrowserApp } from "./browsers";
import { clickViewChanged, usableBrowserSnapshot, viewChangedApartFromNumbers, wholePageVisible, type BrowserSnapshot } from "./browser-readiness";
import { axControlsInView, axSnapshot, WHOLE_PAGE, type AxRead } from "./browser-ax";
import { matchPageLink, matchPageSection, linkLabelKey, linkSearchLabels, scopedLinkGoal, NEAR_VIEWPORT, type PageLinkRef } from "./link-search";

const SCROLL_PX = 600;
const MAX_TEXT_CHARS = 60_000; // keeps state well under Jev's 32k-token limit
const EMPTY_PAGE_RETRY_MS = 3_600;
const UNCHANGED_CLICK_RETRY_MS = 300;
/** AX nodes walked by the post-click probe: Chrome's AXWebArea was node ~66 on Wikipedia (23 ms). If it
 * is not reached (a long tab strip first), the probe finds nothing and a full read follows. */
const PROBE_ELEMENTS = 200;
/** Enabled page controls a ready Chrome AX tree always gives AXPress (checked on YouTube: 273 buttons,
 * 45 checkboxes, 4 radios, all pressable). Right after AX turns on they come without it for ~1 s (the
 * order-form radios did): that read is stale. Links are checked separately, enabled or not. */
const STALE_IF_UNPRESSABLE = new Set(["AXButton", "AXRadioButton", "AXCheckBox", "AXPopUpButton", "AXMenuButton"]);
/** The AX read is stale (see axRead) when most page controls lack AXPress. A stale read lacks it on all
 * of them (order form, fresh Chrome: 4 of 4 for ~2 s, then 0); a ready page can have a few that never
 * get it (Gmail's side-panel tabs: 5 radios), and calling that stale cost a ~3 s semantic read on every
 * Gmail read. */
const staleAx = (elements: AxRead["elements"]) => {
  const controls = (elements ?? []).filter((e) => e.in_web_content &&
    (e.role === "AXLink" || (STALE_IF_UNPRESSABLE.has(e.role) && e.enabled !== false)));
  const unpressable = controls.filter((e) => !e.actions?.includes("AXPress")).length;
  return unpressable > 0 && unpressable * 2 >= controls.length;
};
/** axRead: the window still shows our tab's previous page while the tab navigates. */
const NAVIGATING = Symbol("navigating");
/** axRead: our tab's page, but its AX tree is still filling in (controls without AXPress). */
const STALE = Symbol("stale");
/** How long a stale AX read is read again before falling back to a semantic read. Chrome fills the tree
 * in within ~2 s of turning AX on; a semantic read of a long page costs ~10 s (Wikipedia, Dec 16). */
const STALE_AX_WAIT_MS = 2500;
/** Chrome's AX tree follows DOM changes with a lag: a read only counts as current if the page had been
 * still (no DOM change, layout shift, scroll or resize) for this long before it started. */
const QUIET_BEFORE_READ_MS = 300;

/** Cua's change mark for a tab (jevdrive's Cua fork): how the page changed since the previous mark. An older
 * Cua ignores `watch` and answers with a plain read (no `watch` field): then nothing is known. */
interface ChangeMark {
  status: string;
  url?: string;
  watch?: { fresh: boolean; changes: number | null; quiet_ms: number | null };
}
/** Fewer AX elements than this: a semantic read is cheaper than waiting for the AX tree. */
const SMALL_PAGE_ELEMENTS = 800;
/** What a read returns meanwhile: not ready (read() polls again, then reads by tab id). */
const NAVIGATING_SNAPSHOT: BrowserSnapshot = Object.freeze({ status: "loading", refs: [], content_refs: [], outline: "" }) as BrowserSnapshot;

/**
 * A page can look ready while the content the goal needs is still being fetched (MDN's search: the
 * header and search box render at once, the results ~2 s later, with no loading indicator and no
 * load state from Cua). Only Jev can tell that something expected is missing, so waiting is an
 * option it chooses, not a delay we add to every read.
 */
const WAIT_OPTION: Candidate = {
  id: "wait_for_page",
  label: "wait for the page",
  role: "wait",
  kind: "wait",
  index: -1,
  description: "Wait for this page to finish loading. Use it when content this page should show for the goal (for example search results) has not appeared yet. Ends as soon as the page changes.",
};

interface Tab {
  target_id: string;
  tab_id: string;
}

type Ref = PageLinkRef;

const clean = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 100);
// Text and wrapper nodes inside links repeat the link's name; the link itself is the candidate.
const SKIP_ROLES = new Set(["statictext", "generic", "inlinetextbox"]);
const clickable = (r: Ref) => r.actions?.includes("click") && !!r.name && !!clean(r.name) && !SKIP_ROLES.has(r.role);
const pageKey = (url?: string) => url?.split("#", 1)[0] ?? "";
/** Lowercase words joined by single spaces (letters and digits only), for whole-word matching. */
const words = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** How the page's clickable elements moved since `seen` (ids with #n ordinals shift if a duplicate appears or goes).
 * Numbers are ignored: a label that only counts (a video's "1 Minutes 12 Seconds of 23 Minutes" button, a
 * live score, a countdown) is the same element, not a page still loading. Without this, a playing YouTube
 * video discarded every decision until the load budget ran out (12 discards, ~5 s, to press "1.0"). The
 * click itself still checks its target's name (Cua `expect`). */
function compareActions(seen: Observation, now: Candidate[], url?: string): "same" | "grew" | "changed" {
  if (url !== seen.url) return "changed";
  const count = (cs: Candidate[]) => {
    const m = new Map<string, number>();
    for (const c of cs) if (c.kind === "click") {
      const k = `${c.role}:${c.label.replace(/\d+(?:[.,:]\d+)*/g, "#")}`;
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return m;
  };
  const before = count(seen.candidates);
  const after = count(now);
  for (const [k, n] of before) if (after.get(k) !== n) {
    if (process.env.JEVDRIVE_TRACE) process.stderr.write(`watch changed: ${k} ${n} -> ${after.get(k) ?? 0}\n`);
    return "changed";
  }
  return after.size > before.size ? "grew" : "same";
}

export type DrawStep = { key: string } | { text: string } | { click: [number, number] } | { double_click: [number, number] } | { drag: [number, number][] };

export class BrowserSurface implements Surface {
  readonly kind = "browser" as const;
  private refs: Ref[] = [];
  /** Candidates of the latest snapshot, by id. Older refs are invalid once a newer snapshot exists. */
  private current = new Map<string, Candidate>();
  private page: { title?: string; url?: string } = {};
  private goal?: string;
  private lookupLabels: string[] = [];
  private scopedLink?: ReturnType<typeof scopedLinkGoal>;
  private readonly linkLookups = new Map<string, { label: string; missedOutline?: string }>();
  /** Screens scrolled down from the top of the current page (we track it; Cua does not report it). */
  private screensDown = 0;
  private lastBody = "";
  private lastOutline = "";
  /** A scroll down stopped moving the page: only then is scrolling up offered (search downward first). */
  private atBottom = false;
  /** Pages (URL without #fragment) where a wait ended with no change: not offered there again. */
  private waitedInVain = new Set<string>();
  private pendingRead?: Promise<BrowserSnapshot | "failed">;
  private watchChange?: Observation;
  /** Off-screen links offered as find_link options in the latest AX read: label key → element token. */
  /** Goal-named links further down the page, by label key: an AX ref when the read walked that far, else
   * the page link list's exact name and href (revealed before the click). */
  private readonly offscreenLinks = new Map<string, { ref?: string; name: string; href?: string }>();

  private constructor(
    readonly app: BrowserApp,
    readonly mode: BrowserMode,
    readonly pid: number,
    private windowId: number,
    private tab: Tab,
    private bounds: { width: number; height: number },
    private readonly exactNewTab = false,
  ) {}

  get appName() {
    return this.app.name;
  }

  /** Bound capabilities for the page tools. Never expose these as caller-supplied refs. */
  pageTarget(): Readonly<Tab> { return { ...this.tab }; }

  /** Read-only setup for voice: bind the selected tab of an existing window, never launch. */
  static async selected(app: BrowserApp, pid: number, windowId: number): Promise<BrowserSurface> {
    const { win, tab } = await attach(pid, "mine", undefined, app.name, undefined, { windowId, appName: app.name });
    const s = new BrowserSurface(app, "mine", pid, windowId, tab,
      { width: win.bounds?.width ?? 1200, height: win.bounds?.height ?? 800 });
    s.warmUp();
    return s;
  }

  /** Confirm the visible page without re-attaching or starting another AX warm-up. Tab ids can
   * rotate between reads; require a unique URL in this window as well as an active tab. */
  async selectedAt(url: string): Promise<boolean> {
    const shown = await this.shown();
    if (shown) return shown.visible && shown.url === url;
    const state = await cua.call<{ status: string; tabs?: { url?: string; active?: boolean }[] }>(
      "get_browser_state", { pid: this.pid, window_id: this.windowId });
    const matches = state.tabs?.filter(t => t.url === url);
    return state.status === "ok" && matches?.length === 1 && matches[0]?.active === true;
  }

  /** Asked of this tab itself, by its id: is it the one shown (a page is "visible" only while it is the
   * selected tab of a window on screen), and its URL. CDP has no selected-tab bit; going through the window
   * meant matching window titles, which broke on an elided title (Dec 23). Undefined before Poltergeist
   * 0.1.2, or when the tab is gone (false then). */
  private async shown(): Promise<{ visible: boolean; url?: string } | undefined> {
    if (!(await cua.accepts("get_browser_state", "visibility"))) return undefined;
    const r = await cua.call<{ status: string; visible?: boolean; url?: string }>("get_browser_state", { ...this.tab, visibility: true })
      .catch(() => undefined);
    return { visible: r?.status === "ok" && r.visible === true, url: r?.url };
  }

  /** Whether this tab is still the one selected in its window: the user may have switched tabs, or a link
   * opened another and the browser moved to it. False when the tab is gone or selection can't be shown. */
  async isSelected(): Promise<boolean> {
    const shown = await this.shown();
    if (shown) return shown.visible;
    const snap = await cua.call<{ status: string; page?: { url?: string } }>("get_browser_state", { ...this.tab }).catch(() => undefined);
    return snap?.status === "ok" && !!snap.page?.url && this.selectedAt(snap.page.url).catch(() => false);
  }

  /** Open (or attach to) a browser and optionally go to `url`. */
  static async open(
    mode: BrowserMode,
    opts: { url?: string; tab?: "new" | "current"; windowTitle?: string; browser?: string; claim?: (pid: number) => Promise<void> } = {},
  ): Promise<BrowserSurface> {
    const current = opts.tab === "current";
    if (current && (mode !== "mine" || !opts.url || !/^https?:\/\//i.test(opts.url) || !URL.canParse(opts.url))) {
      throw new Error("current tab requires an HTTP(S) URL and browser mine");
    }
    const named = resolveBrowser(opts.browser);
    if (opts.browser && !named) {
      throw new Error(
        `"${opts.browser}" is not a Chromium browser jevdrive can drive page-by-page (supported: ${CHROMIUM_BROWSERS.map((b) => b.name).join(", ")}). ` +
          "For Safari or Firefox, use it as a native app (app: \"Safari\") instead.",
      );
    }
    let app: BrowserApp;
    let pid: number;
    let before: string[] | undefined; // the window's tab URLs, in order, before opening the url
    if (mode === "isolated") {
      // A fresh profile in a browser Cua launches. Never the user's running browser: passing its pid bound
      // their own window, without the existing-profile consent (browser_consent_required, Dec 17).
      const prep = await cua.call("browser_prepare", { allow_launch: true, profile: { mode: "isolated_new" } });
      pid = prep.prepared_pid;
      await opts.claim?.(pid);
      app = named ?? (await appOfPid(pid)) ?? CHROMIUM_BROWSERS[0]!;
    } else {
      if (current) {
        // Choose an existing visible browser window once. Bind that exact window or fail;
        // never launch, switch windows on refusal, or select a tab by the destination URL.
        const { windows } = await cua.call<{ windows: any[] }>("list_windows", {});
        const matches = windows.filter(w => w.layer === 0 && w.is_on_screen && w.on_current_space !== false &&
          w.title && w.kind !== "window_sharing_indicator" && resolveBrowser(w.app_name) &&
          (!named || named.name === w.app_name) && (!opts.windowTitle || w.title.toLowerCase().includes(opts.windowTitle.toLowerCase())));
        const win = cua.pickWindow(matches);
        if (!win || (matches.length > 1 && matches.some(w => w !== win &&
            (!Number.isInteger(w.z_index) || !Number.isInteger(win.z_index) || w.z_index === win.z_index)))) {
          throw new Error("cannot identify the current browser window; select it first");
        }
        await opts.claim?.(win.pid);
        const s = await BrowserSurface.selected(resolveBrowser(win.app_name)!, win.pid, win.window_id);
        await s.navigate(opts.url!);
        return s;
      }
      app = named ?? (await frontmostRunningBrowser()) ?? CHROMIUM_BROWSERS[0]!;
      // Identify and claim the process before opening a new tab in it.
      const launchArgs = { bundle_id: app.bundleId };
      // launch_app costs ~550 ms even for a running browser. Running with a normal window: use its pid
      // (list_apps ~20 ms, as openApp does for native apps); otherwise launch (it also reopens a window).
      pid = (await runningBrowserWithWindow(app)) ?? (await launchBrowser(app));
      await opts.claim?.(pid);
      if (opts.url && (await hasOpenTab())) {
        // jevdrive's Cua build opens the tab itself and says which one it is: no guessing, and the
        // user's other tabs (even ones already at this URL) are never used.
        const anchor = await attach(pid, mode, opts.windowTitle, app.name, undefined, undefined, (tabs) => tabs[0]);
        const r = await cua.call<{ status: string; tab_id?: string }>("browser_open_tab", { ...anchor.tab, url: opts.url });
        if (r.status !== "ok" || !r.tab_id) throw new CuaError("browser_open_tab", r);
        const s = new BrowserSurface(app, mode, pid, anchor.win.window_id,
          { target_id: anchor.tab.target_id, tab_id: r.tab_id },
          { width: anchor.win.bounds?.width ?? 1200, height: anchor.win.bounds?.height ?? 800 },
          true);
        s.warmUp();
        return s;
      }
      if (opts.url) {
        // Upstream Cua (no browser_open_tab): the new tab is the one inserted into the window's tab list (by position: its URL may redirect,
        // other tabs may share it, tab ids change on every read, and Cua reports no active tab while the
        // browser is in the background).
        before = await attach(pid, mode, opts.windowTitle, app.name, undefined, undefined, () => ({ tab_id: "before" }))
          .then((r) => r.tabs.map((t) => t.url ?? ""), () => undefined);
        const opened = await cua.call("launch_app", { ...launchArgs, urls: [opts.url] });
        if (opened.pid !== pid) throw new Error("the browser process changed while opening the requested tab; start again");
      }
    }
    const { win, tab } = await attach(pid, mode, opts.windowTitle, app.name, mode === "mine" ? opts.url : undefined, undefined,
      before === undefined ? undefined : (tabs) => newTab(before!, tabs));
    const s = new BrowserSurface(app, mode, pid, win.window_id, tab, { width: win.bounds?.width ?? 1200, height: win.bounds?.height ?? 800 });
    s.warmUp();
    if (opts.url && mode === "isolated") await s.navigate(opts.url);
    return s;
  }

  /** Browser capabilities are session-scoped. Never replace an exact new tab by guessing. */
  static async reopen(ref: Extract<SurfaceRef, { kind: "browser" }>, claim?: (pid: number) => Promise<void>): Promise<{ surface: BrowserSurface; note?: string }> {
    if (ref.exact_new_tab) {
      throw new Error("the original tab binding expired; start a new run rather than resuming on a different tab");
    }
    if (ref.mode === "mine") {
      // Browser bindings end with the Cua session, i.e. with the process (each CLI command). Rebind only
      // the same tab: same browser process and window, and the one tab there showing the exact URL the
      // run left. Anything else (window closed, tab navigated, two tabs at that URL) is refused.
      const app = resolveBrowser(ref.browser);
      const expired = "the original browser tab binding expired, and the same window no longer shows exactly one tab at the run's URL; select the intended tab and start a new run";
      if (!app || !ref.url || !ref.window_id) throw new Error(expired);
      await claim?.(ref.pid);
      const { win, tab } = await attach(ref.pid, "mine", undefined, app.name, ref.url, { windowId: ref.window_id, appName: app.name })
        .catch((e) => { throw new Error(`${expired} (${e instanceof Error ? e.message : String(e)})`.slice(0, 600)); });
      const s = new BrowserSurface(app, "mine", ref.pid, win.window_id, tab, { width: win.bounds?.width ?? 1200, height: win.bounds?.height ?? 800 });
      s.warmUp();
      return { surface: s };
    }
    const surface = await BrowserSurface.open("isolated", { url: ref.url, browser: ref.browser, claim });
    return {
      surface,
      note: `the isolated browser had closed, so a fresh one was opened at ${ref.url ?? "a blank page"}; anything typed earlier is gone`,
    };
  }

  async navigate(url: string): Promise<void> {
    const r = await cua.call<{ status: string }>("browser_navigate", { ...this.tab, url });
    if (r.status !== "ok") throw new CuaError("browser_navigate", r);
  }

  setGoal(goal: string): void {
    if (this.goal === goal) return;
    this.goal = goal;
    const lookupEnabled = process.env.JEVDRIVE_BROWSER_FIND !== "0";
    this.scopedLink = lookupEnabled ? scopedLinkGoal(goal) : undefined;
    this.lookupLabels = this.scopedLink ? [this.scopedLink.label] : lookupEnabled ? linkSearchLabels(goal) : [];
    this.linkLookups.clear();
  }

  private canLookUp(key: string, label: string): boolean {
    const attempt = this.linkLookups.get(key);
    return !attempt || (attempt.label === label && attempt.missedOutline !== undefined && attempt.missedOutline !== this.lastOutline);
  }

  async observe(): Promise<Observation> {
    const obs = this.build(await this.read(true));
    this.restTabs = this.tabUrls();
    return obs;
  }

  /** Read immediately. After a click, briefly retry an unchanged view; an empty loading shell
   * gets the longer readiness budget. A scroll does one read with no retry. */
  private async snapshot(waitNavigation = false, afterClick = false): Promise<BrowserSnapshot> {
    if (process.env.JEVDRIVE_BROWSER_SNAPSHOT === "semantic") return this.semanticRead();
    // Chrome's AX tree (browser-ax.ts) costs 2.4–4.6 s to turn on once per browser process (warmUp
    // starts that at attach), then 0.03–0.5 s per read on any page; semantic_v2 is ~0.1 s on a short
    // page and ~2.5 s on every read of a long one. Semantic until AX is on, AX after.
    // Before AX is on, take whichever answers first: semantic, or AX once warmUp finishes (at once
    // when the browser already had accessibility on).
    if (this.axWarm && !this.axLive && this.staleSize > 0 && this.staleSize < SMALL_PAGE_ELEMENTS) {
      // Chrome's AX tree is still filling in (for ~2 s after it turns on, it lags pages and links have
      // no AXPress), and this page is small: read it by tab id (~0.1 s). AX is checked alongside.
      this.axCheck ??= this.axRead(false).then(() => {}, () => {}).finally(() => { this.axCheck = undefined; });
      return this.semanticRead();
    }
    if (this.axWarm) {
      let ax = await this.axRead(afterClick && waitNavigation);
      // Stale: read AX again shortly instead of a semantic read of the whole page.
      const until = performance.now() + STALE_AX_WAIT_MS;
      // A small page: its semantic read is ~0.1 s, waiting for AX costs up to ~2 s (47 elements: 12
      // polls, Dec 16). Long pages keep waiting: their semantic read takes seconds.
      while (ax === STALE && this.staleSize >= SMALL_PAGE_ELEMENTS && performance.now() < until) {
        await sleep(150);
        ax = await this.axRead(false);
      }
      if (ax === STALE) return this.semanticRead();
      if (ax !== NAVIGATING) return ax ?? this.semanticRead();
      // Our tab is on its way to a new page and the window still shows the old one: not ready yet.
      // read() polls again, and reads by tab id (semantic) only when this outlasts its budget.
      return waitNavigation ? NAVIGATING_SNAPSHOT : this.semanticRead();
    }
    const semantic = this.semanticRead();
    if (!this.warming) return semantic;
    // One AX read for everyone waiting on the warm-up: the readiness loop polls several times before AX
    // is on, and each poll used to queue its own full read. Six fired at once and took ~4.1 s each
    // instead of ~0.5 s, holding up the first decision and the first click's read (measured Dec 2).
    this.axAfterWarm ??= this.warming
      .then(async () => {
        const ax = this.axWarm ? await this.axRead() : undefined;
        return ax && ax !== NAVIGATING && ax !== STALE ? ax : semantic;
      })
      .finally(() => { this.axAfterWarm = undefined; });
    return Promise.any([semantic, this.axAfterWarm]).catch(() => semantic);
  }

  private axAfterWarm?: Promise<BrowserSnapshot>;
  /** Elements in the last stale AX read: how big the page is. */
  private staleSize = 0;
  /** An AX read came back complete: the tree follows the page from here on. */
  private axLive = false;
  private axCheck?: Promise<void>;
  private axWarm = false;
  /** Turning on Chrome's accessibility costs ~2.4–4.6 s once per browser process, on any page (even
   * about:blank). Start it at attach, in the background, so it overlaps the page load and first read. */
  private warming?: Promise<void>;
  private warmUp(): void {
    this.warming = cua.call("get_window_state", { pid: this.pid, window_id: this.windowId, include_screenshot: false, max_elements: 1 })
      .then(() => { this.axWarm = true; }, () => {});
  }
  /** The page through the window's AX tree, and the URL from Cua's cheap default browser read
   * (~40 ms), which also proves the tab binding is still alive. */
  private async semanticRead(): Promise<BrowserSnapshot> {
    this.stillRead = false;
    const snap = await cua.call<BrowserSnapshot>("get_browser_state", { ...this.tab, snapshot_format: "semantic_v2" });
    if (snap.status !== "ok") throw new CuaError("get_browser_state", snap);
    return snap;
  }

  /** Undefined when the AX read is stale: for up to ~2 s after Chrome's accessibility turns on, Cua
   * 0.73 returns page links without AXPress (cached), and they can't be pressed (suspected_noop). A
   * ready Chrome link always has AXPress, so one without it means: use the semantic read this time. */
  private async axRead(probe = false): Promise<BrowserSnapshot | typeof NAVIGATING | typeof STALE | undefined> {
    // After a click, a full read of a long page (0.4–1.1 s on Wikipedia) mostly finds the old page while
    // the new one loads. The window's AXWebArea comes within the first ~70 nodes of the walk: reading only
    // those (~25 ms) says whether the old page is still drawn. Full read once it is not, or when unsure.
    if (probe && this.page.url) {
      const [head, tab] = await Promise.all([
        cua.call<AxRead>("get_window_state", { pid: this.pid, window_id: this.windowId, include_screenshot: false, tree_format: "elements", max_elements: PROBE_ELEMENTS, timeout_ms: 1000 }),
        this.mark(),
      ]);
      if (tab.status !== "ok") throw new CuaError("get_browser_state", tab);
      const web = head.elements?.find((e) => e.role === "AXWebArea" && e.in_web_content);
      if (web?.url && tab.url && pageKey(web.url) !== pageKey(tab.url) && pageKey(web.url) === pageKey(this.page.url)) return NAVIGATING;
      // A just-drawn page's first links can lack AXPress for a moment; a full read now would be stale and
      // fall back to a semantic read (1.5 s on Wikipedia). Poll the probe instead.
      if (staleAx(head.elements)) return NAVIGATING;
    }
    // The change mark runs alongside the read: a change before the mark shows as a short quiet_ms (the read
    // is not trusted as still), a change after it is counted by the next mark.
    // Once the tree is live, read only what is inside the page's viewport: Jev reads only that, and a long
    // article is 85–95% off-screen (Wikipedia: 3,300–4,100 nodes, 400–650 ms for the whole tree). The
    // page's links come from one script call instead, for the goal-named off-screen link options.
    const viewportOnly = this.axLive && !WHOLE_PAGE && this.viewportReads;
    const [first, tab, links] = await Promise.all([
      this.fullRead(viewportOnly),
      this.mark(),
      viewportOnly ? this.pageLinks() : undefined,
    ]);
    let ax = first;
    // The page draws more controls in its viewport than the read found: the read pruned something visible
    // (Amazon, one screen down: a product list). Read the whole tree this time. The page's own count runs
    // below the AX one on the pages checked (Wikipedia, GitHub, HN, MDN, BBC, YouTube), so this is a net, not a proof.
    // Only when something was pruned: a page still loading has fewer AX controls than DOM ones too, and
    // re-reading it whole then costs a full read of the page that just arrived.
    if (viewportOnly && (first.offscreen_pruned ?? 0) > 0 && links?.controls !== undefined && axControlsInView(first) < links.controls) {
      if (process.env.JEVDRIVE_TRACE) process.stderr.write(`viewport read short: ${axControlsInView(first)} < ${links.controls} controls; reading all\n`);
      ax = await this.fullRead(false);
    }
    this.links = links && tab.url ? { url: tab.url, list: links.list } : undefined;
    if (tab.status !== "ok") throw new CuaError("get_browser_state", tab);
    this.stillRead = false;
    // The window's AX tree shows its selected tab. If that page is not our tab's (the user switched tabs,
    // or a navigation is mid-way), read our tab by its id instead (semantic; slower, never another tab).
    const web = ax.elements?.find((e) => e.role === "AXWebArea" && e.in_web_content);
    if (web?.url && tab.url && pageKey(web.url) !== pageKey(tab.url)) {
      // Still our tab's previous page: a navigation (a click on a link) is under way, the new page not
      // drawn yet. Reading by tab id here cost a semantic read after every link click (20 s on Wikipedia's
      // Logarithm article). Any other page: another tab is selected; read ours by its id.
      return this.page.url && pageKey(web.url) === pageKey(this.page.url) ? NAVIGATING : undefined;
    }
    // After a click, a stale read is a page still settling: poll again (read() falls back to the semantic
    // read only when its budget runs out). Elsewhere, read by tab id this time.
    if (!staleAx(ax.elements)) this.axLive = true;
    if (staleAx(ax.elements)) {
      this.staleSize = ax.elements?.length ?? 0;
      if (process.env.JEVDRIVE_TRACE) process.stderr.write(`ax stale: ${this.staleSize} elements\n`);
      return probe ? NAVIGATING : STALE;
    }
    // Iframe documents are outside the change mark: a page showing one is watched by reading it again.
    const documents = ax.elements?.filter((e) => e.role === "AXWebArea" && e.in_web_content).length ?? 0;
    const w = tab.watch;
    this.stillRead = !!w && !w.fresh && (w.quiet_ms ?? 0) >= QUIET_BEFORE_READ_MS && documents === 1;
    return axSnapshot(ax, tab.url);
  }

  /** Cua builds without `web_viewport_only` refuse it as an unknown argument: read the whole tree there. */
  private viewportReads = true;
  private async fullRead(viewportOnly: boolean): Promise<AxRead> {
    const args = { pid: this.pid, window_id: this.windowId, include_screenshot: false, tree_format: "elements", max_elements: 8000, timeout_ms: 4000 };
    if (!viewportOnly) return cua.call<AxRead>("get_window_state", args);
    try {
      return await cua.call<AxRead>("get_window_state", { ...args, web_viewport_only: true });
    } catch (e) {
      if (!(e instanceof CuaError) || !/web_viewport_only/.test(JSON.stringify(e.payload))) throw e;
      this.viewportReads = false;
      return cua.call<AxRead>("get_window_state", args);
    }
  }

  /** Every rendered link on the page (name and href) and how many controls it draws in its viewport, from one
   * script call; undefined on Cua builds without it. */
  private links?: { url: string; list: { name: string; href: string }[] };
  private async pageLinks(): Promise<{ list: { name: string; href: string }[]; controls?: number } | undefined> {
    const r = await cua.call<{ status?: string; links?: { name: string; href: string }[]; controls_in_view?: number }>(
      "get_browser_state", { ...this.tab, links: true }).catch(() => undefined);
    return r?.status === "ok" && r.links ? { list: r.links, controls: r.controls_in_view } : undefined;
  }

  /** The tab's URL, and how its page changed since the previous mark (see ChangeMark). A refused mark
   * (e.g. a browser policy) falls back to the plain read: the URL without change counts. */
  private async mark(): Promise<ChangeMark> {
    try {
      return await cua.call<ChangeMark>("get_browser_state", { ...this.tab, watch: "mark" });
    } catch (e) {
      if (!(e instanceof CuaError)) throw e;
      if (process.env.JEVDRIVE_TRACE) process.stderr.write(`watch mark refused: ${JSON.stringify(e.payload).slice(0, 200)}\n`);
      return cua.call<ChangeMark>("get_browser_state", { ...this.tab });
    }
  }

  /** Nothing changed on the page (same URL) since the previous mark. */
  private async unchanged(): Promise<boolean> {
    const mark = await this.mark().catch(() => undefined);
    const w = mark?.watch;
    if (process.env.JEVDRIVE_TRACE) process.stderr.write(`watch mark: ${JSON.stringify(w)}\n`);
    return !!w && !w.fresh && w.changes === 0 && !!mark?.url && !!this.page.url && pageKey(mark.url) === pageKey(this.page.url);
  }

  /** The latest snapshot is an AX read of a page that was still when it started (see QUIET_BEFORE_READ_MS). */
  private stillRead = false;

  /** A typeable page ref for `field` from a semantic query (typing goes through browser_type). */
  private async semanticField(field: string): Promise<Ref | undefined> {
    const snap = await cua.call<BrowserSnapshot>("get_browser_state", { ...this.tab, snapshot_format: "semantic_v2", query: field });
    const want = field.replace(/^[a-z]+:/, "").toLowerCase();
    const typeable = (snap.refs ?? []).filter((r) => r.actions?.includes("type"));
    const exact = typeable.filter((r) => clean(r.name ?? "").toLowerCase() === want);
    return exact.length === 1 ? exact[0] : exact.length === 0 && typeable.length === 1 ? typeable[0] : undefined;
  }

  /**
   * A freshly served page can show its controls before its scripts make them work (MDN's search
   * button: a click on the first rendered view was lost, the same click after the page settled
   * opened the search box). Cua reports no load or hydration state, and a page can sit unchanged
   * for a while before hydrating, so no fixed quiet period proves readiness. Instead, read the page
   * while Jev decides and report how its actions moved: "changed" (URL changed, or an element Jev saw
   * vanished or its duplicates shifted), "grew" (only new elements appeared, e.g. lazy content) or
   * "same". Reads run at half duty and stop when the decision arrives, so a page that holds still
   * adds no wait. Unless changed, the newest snapshot becomes current, so the chosen element is
   * clicked through a valid ref.
   */
  /** The read in which watch() saw the page change (see keepsChoice). */
  private changedSnap?: BrowserSnapshot;

  /**
   * The page changed while Jev decided (a new page settling, content loading elsewhere). A choice to act
   * stands while the newer read still offers it: whether the press lands on that element is checked at
   * the click itself (pointerClick: Cua refuses a click whose point no longer presses it), typing reads
   * the field back. The newer read becomes current, so the click aims where the element is now.
   */
  keepsChoice(seen: Observation, chosen: Candidate): boolean {
    const snap = this.changedSnap;
    this.changedSnap = undefined;
    if (!snap || snap.page?.url !== seen.url) return false;
    const now = this.build(snap);
    if (chosen.kind === "type") {
      const want = chosen.label.toLowerCase();
      return this.refs.some((r) => r.actions?.includes("type") && NEAR_VIEWPORT.has(r.visibility ?? "") &&
        (clean(r.name ?? "") || "(unnamed)").toLowerCase() === want);
    }
    return (chosen.kind === "click" || chosen.kind === "find_link") && now.candidates.some((c) => c.id === chosen.id);
  }


  async watch(seen: Observation, until: Promise<unknown>): Promise<"same" | "grew" | "changed"> {
    this.changedSnap = undefined;
    this.watchChange = undefined;
    this.pendingRead = undefined;
    const before = { page: this.page, outline: this.lastOutline };
    if (this.stillRead) {
      // The page was still when it was read: ask it whether anything changed since (a few ms) instead of
      // reading it again. Anything at all (DOM, layout shift, scroll, resize, a new document) means read
      // and judge it as below.
      await until.then(() => {}, () => {});
      if (await this.unchanged()) return "same";
      const snap = await this.snapshot().catch(() => undefined);
      if (!snap) return "changed"; // mid-navigation: look again
      const moved = compareActions(seen, this.clickCandidates(snap.refs ?? []), snap.page?.url);
      if (moved === "changed") { this.changedSnap = snap; return moved; }
      const observed = this.build(snap);
      if (viewChangedApartFromNumbers(before, snap)) this.watchChange = observed;
      return moved;
    }
    let decided = false;
    const arrived = until.then(() => { decided = true; }, () => { decided = true; });
    let latest: BrowserSnapshot | undefined;
    let grew = false;
    while (!decided) {
      const started = performance.now();
      let snap: BrowserSnapshot;
      // Don't hold the decision for a read still in flight: what was seen so far stands.
      const read = this.snapshot().then((s) => s, () => "failed" as const);
      const got = await Promise.race([read, arrived.then(() => "decided" as const)]);
      if (got === "decided") { this.pendingRead = read; break; }
      if (got === "failed") return "changed"; // mid-navigation: look again
      snap = got;
      const moved = compareActions(seen, this.clickCandidates(snap.refs ?? []), snap.page?.url);
      if (moved === "changed") { this.changedSnap = snap; return moved; }
      grew ||= moved === "grew";
      latest = snap;
      if (!decided) await Promise.race([sleep(performance.now() - started), arrived]);
    }
    if (latest) {
      const observed = this.build(latest);
      // A static confirmation can arrive during inference without changing any controls.
      if (viewChangedApartFromNumbers(before, latest)) this.watchChange = observed;
    }
    return grew ? "grew" : "same";
  }

  private async read(waitReady: boolean, beforeClick?: BrowserSnapshot): Promise<BrowserSnapshot> {
    const snapshot = () => this.snapshot(waitReady, !!beforeClick);
    const started = performance.now();
    let snap = await snapshot();
    if (!waitReady) return snap;
    let backoff = beforeClick ? 50 : 100;
    // The link may have opened a new tab: then this one never changes. Asked alongside the retries, so a
    // link that navigates here (almost all of them) never waits for the answer.
    const tabs = beforeClick && this.linkTabs;
    let opened: Tab | undefined, asking = false;
    const ask = () => {
      if (!tabs || asking || opened) return;
      asking = true;
      void this.openedTab(tabs).then((t) => { opened = t; asking = false; });
    };
    while (true) {
      // A new URL over the old page's exact content: the browser committed the navigation but still
      // shows the previous document. Not ready yet (reading it made Jev see one page under another's URL).
      const oldDocument = !!beforeClick && snap.page?.url !== beforeClick.page?.url && !!snap.outline && snap.outline === beforeClick.outline;
      const usable = usableBrowserSnapshot(snap) && !oldDocument;
      if (usable && (!beforeClick || clickViewChanged(beforeClick, snap))) return snap;
      const budget = usable ? UNCHANGED_CLICK_RETRY_MS : EMPTY_PAGE_RETRY_MS;
      const remaining = started + budget - performance.now();
      if (remaining <= 0 && tabs && !opened) opened = await this.openedTab(tabs);
      if (opened) {
        this.tab = opened;
        this.linkTabs = undefined;
        this.followed = true;
        return this.read(true);
      }
      if (remaining <= 0) return snap === NAVIGATING_SNAPSHOT ? this.semanticRead() : snap;
      ask();
      await sleep(Math.min(backoff, remaining));
      snap = await snapshot();
      // Polling a navigation is a ~25 ms probe (axRead): keep it frequent so the full read starts soon
      // after the new page is drawn.
      backoff = snap === NAVIGATING_SNAPSHOT ? 50 : Math.min(backoff * 2, 400);
    }
  }

  private async observeAfterClick(): Promise<Observation> {
    const obs = this.build(await this.read(true, { page: this.page, outline: this.lastOutline }));
    this.restTabs = this.tabUrls();
    return obs;
  }

  /** The window's tab URLs, read while Jev decides (never waited for before that): what a link click's
   * new tab is told apart from. */
  private restTabs?: Promise<string[] | undefined>;
  /** Set for the click of a link: the tabs before it. */
  private linkTabs?: string[];
  private followed = false;

  /** Turn a snapshot into what Jev sees. Uses the current scroll position / end-of-page state. */
  private build(snap: BrowserSnapshot): Observation {
    this.refs = snap.refs ?? [];
    this.viewport = snap.viewport;
    if (snap.page?.url !== this.page.url) {
      this.screensDown = 0; // a new page starts at the top
      this.atBottom = false;
    }
    this.page = snap.page ?? {};
    const outline = String(snap.outline ?? "");
    this.lastOutline = outline;
    const body =
      (outline.length > MAX_TEXT_CHARS ? outline.slice(0, MAX_TEXT_CHARS) + "\n[page outline cut]" : outline) +
      (snap.snapshot?.complete === false ? "\n[more of the page exists outside the visible area]" : "");
    this.lastBody = body;
    const text = this.header() + body;

    const candidates = this.clickCandidates(this.refs);
    const key = pageKey(this.page.url);
    // On a page that fits the screen every link is already an option, so scrolling and a page-wide
    // link lookup can't find anything new; offering them only splits Jev's choice (a 5-link page
    // put 0.46 on scroll and 0.31 on lookup, 0.20 on the right link, and handed off).
    // Whole-page mode: every link on the page is already an option (AXPress works off-screen).
    const fits = wholePageVisible(snap) || (WHOLE_PAGE && this.refs.some((r) => this.isAxRef(r.ref)) && outline.length <= MAX_TEXT_CHARS);
    // An AX read lists every link on the page, off-screen ones included, with where it goes. Offer the
    // off-screen links the goal names (whole words), each going to one place, as one-step options.
    this.offscreenLinks.clear();
    if (WHOLE_PAGE && fits) {
      // nothing further down to offer
    } else if (!this.scopedLink && this.refs.some((r) => this.isAxRef(r.ref))) {
      const nearby = new Set(candidates.filter((c) => c.role === "link").map((c) => linkLabelKey(c.label)));
      const nearbyUrls = new Set(this.refs.filter((r) => r.url && candidates.some((c) => c.ref === r.ref)).map((r) => r.url));
      const pageTitle = linkLabelKey((this.page.title ?? "").split(/\s+[-–—|]\s+/u, 1)[0] ?? "");
      const goal = ` ${words(this.goal ?? "")} `;
      // Off-screen links: from the AX read when it walked the whole page, else from the page's link list
      // (a viewport read); those have no AX ref yet and are found by label when chosen (findLink).
      const offscreen: { name: string; url?: string; ref?: string }[] = this.refs
        .filter((r) => r.role === "link" && r.visibility === "offscreen" && r.name && !r.states?.disabled)
        .map((r) => ({ name: r.name!, url: r.url, ref: r.ref }));
      const known = new Set(offscreen.map((l) => l.url));
      if (this.links && this.links.url === this.page.url) {
        for (const l of this.links.list) if (!known.has(l.href)) offscreen.push({ name: l.name, url: l.href });
      }
      const groups = new Map<string, { label: string; links: typeof offscreen }>();
      for (const l of offscreen) {
        const k = words(l.name);
        if (k.length < 3 || !goal.includes(` ${k} `) || nearby.has(linkLabelKey(l.name)) || nearbyUrls.has(l.url) || linkLabelKey(l.name) === pageTitle) continue;
        const g = groups.get(k) ?? { label: clean(l.name), links: [] };
        g.links.push(l);
        groups.set(k, g);
      }
      const unique = [...groups.values()].filter((g) => new Set(g.links.map((l) => l.url ?? l.ref)).size === 1)
        .sort((a, b) => b.label.length - a.label.length).slice(0, 5);
      for (const g of unique) {
        const l = g.links.find((x) => x.ref) ?? g.links[0]!;
        this.offscreenLinks.set(linkLabelKey(g.label), { ref: l.ref, name: l.name, href: l.url });
        candidates.push({
          id: `find_link:${g.label}`, label: g.label, role: "link", kind: "find_link", index: -1, ...(l.url ? { href: l.url } : {}),
          // Plain page-link wording: "without scrolling" read as breaking a goal that allowed only "page links and
          // scrolling", and Jev scrolled 5 screens (~1.1 s each) to reach a link this clicks in one step.
          description: `Click the page link ${JSON.stringify(g.label)}, further down this page.`,
        });
      }
    } else if (/^https?:\/\//.test(key) && !fits) {
      const nearby = new Set(candidates.filter((c) => c.role === "link").map((c) => linkLabelKey(c.label)));
      const pageTitle = linkLabelKey((this.page.title ?? "").split(/\s+[-–—|]\s+/u, 1)[0] ?? "");
      for (const label of this.lookupLabels) {
        if (!this.canLookUp(key, label) || nearby.has(linkLabelKey(label)) || linkLabelKey(label) === pageTitle) continue;
        const instruction = this.linkLookups.has(key) ? "The page content changed after the first search; retry once. " : "";
        const where = this.scopedLink ? ` inside the named section ${JSON.stringify(this.scopedLink.section)}` : " on this page";
        candidates.push({
          id: `find_link:${label}`, label, role: "link", kind: "find_link", index: -1,
          description: `${instruction}Find the exact link ${JSON.stringify(label)}${where} and click it only if there is one match. This can reach off-screen links without scrolling or entering a URL. Use it before scrolling if this is the link the goal asks for.`,
        });
      }
    }
    for (const opt of SCROLL_OPTIONS) {
      if (opt.kind === "scroll_down" && (this.atBottom || fits)) continue;
      if (opt.kind === "scroll_up" && !(this.atBottom && this.screensDown > 0)) continue;
      candidates.push(opt);
    }
    if (/^https?:\/\//.test(key) && !this.waitedInVain.has(key)) candidates.push(WAIT_OPTION);
    this.current = new Map(candidates.map((c) => [c.id, c]));
    const fields = [...new Set(this.refs
      .filter((r) => r.actions?.includes("type") && NEAR_VIEWPORT.has(r.visibility ?? ""))
      .map((r) => clean(r.name ?? "") || "(unnamed)"))];
    return { snapshotId: String(snap.snapshot?.id ?? ""), text, title: this.page.title ?? "", url: this.page.url, candidates, fields };
  }

  /** Visible, labelled, clickable elements, with ids that are stable for an unchanged page. */
  private clickCandidates(refs: Ref[]): Candidate[] {
    const out: Candidate[] = [];
    const seen = new Map<string, number>();
    // Links to the same address are one choice: offered twice, Jev split 0.35/0.05 between two
    // "logarithms" links and handed off. Its other names stay in the description (Hacker News: "6 hours
    // ago" and "59 comments" both open the discussion; offering only the first hid the comments link).
    const byUrl = new Map<string, Candidate>();
    // Same name, same place: one control drawn as nested elements (a Gmail row is two links with the
    // row's text, no URL). Offered twice, Jev split 0.47/0.48 between them and handed off.
    const placed = new Map<string, Frame[]>();
    const overlaps = (a: Frame, b: Frame) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    for (const r of refs) {
      if (!clickable(r) || !(NEAR_VIEWPORT.has(r.visibility ?? "") || (WHOLE_PAGE && this.isAxRef(r.ref)))) continue;
      const label = clean(r.name!);
      if (r.frame) {
        const key = `${r.role}:${label}`;
        const seen = placed.get(key) ?? [];
        if (seen.some((f) => overlaps(f, r.frame!))) continue;
        placed.set(key, [...seen, r.frame]);
      }
      const link = r.role === "link" && r.url && /^https?:/.test(r.url) ? r.url : undefined;
      const same = link && byUrl.get(link);
      if (same) {
        if (same.label !== label && !same.description!.includes(JSON.stringify(label))) {
          same.description += `${/also named/.test(same.description!) ? "," : "; also named"} ${JSON.stringify(label)}`;
        }
        continue;
      }
      // An unscoped exact-name link is not interchangeable with an explicitly scoped one.
      if (r.role === "link" && this.scopedLink && linkLabelKey(r.name!) === linkLabelKey(this.scopedLink.label)) continue;
      let id = `${r.role}:${label}`;
      const n = seen.get(id) ?? 0;
      seen.set(id, n + 1);
      if (n > 0) id = `${id}#${n}`;
      // Where a link goes tells a story's comments from its article, a site's page from an outside one.
      const c: Candidate = { id, label, role: r.role, kind: "click", index: -1, ref: r.ref, ...(link ? { description: `Link to ${this.shortUrl(link)}` } : {}),
        ...(link && /^https?:/i.test(link) ? { href: link } : {}) };
      if (link) byUrl.set(link, c);
      out.push(c);
    }
    return out;
  }

  /** A link's destination, briefly: the path alone on this site, else host and path. */
  private shortUrl(url: string): string {
    try {
      const u = new URL(url);
      const here = this.page.url ? new URL(this.page.url).host : undefined;
      const rest = `${u.pathname}${u.search}`;
      return (u.host === here ? rest : `${u.host}${rest === "/" ? "" : rest}`).slice(0, 80);
    } catch {
      return url.slice(0, 80);
    }
  }

  /** About one screen, keeping ~20% overlap so nothing falls between two views. */
  private scrollPx(): number {
    return Math.max(SCROLL_PX, Math.round(this.bounds.height * 0.8));
  }

  private header(): string {
    const pos = this.screensDown === 0 ? "at the top of the page" : `${this.screensDown} screen(s) down from the top`;
    return `Page: ${this.page.title ?? ""} (${this.page.url ?? ""})\nScroll position: ${pos}${this.atBottom ? " (reached the end of the page)" : ""}\n`;
  }

  async awaitChange(budgetMs: number): Promise<Observation | undefined> {
    const before: BrowserSnapshot = { page: this.page, outline: this.lastOutline };
    const started = performance.now();
    const changed = this.watchChange;
    this.watchChange = undefined;
    if (changed) {
      this.pendingRead = undefined;
      return changed;
    }
    // Consume the in-flight watch read before issuing newer reads or dispatching a click.
    const pending = this.pendingRead;
    this.pendingRead = undefined;
    if (pending) {
      const snap = await pending;
      if (snap !== "failed" && viewChangedApartFromNumbers(before, snap)) return this.build(snap);
    }
    // Brief confirmations can disappear between samples with exponential backoff.
    for (;;) {
      const left = budgetMs - (performance.now() - started);
      if (left <= 0) return undefined;
      await sleep(Math.min(100, left));
      // A still page answers "nothing changed" in a few ms; read it only when something did.
      if (this.stillRead && await this.unchanged()) continue;
      const snap = await this.snapshot();
      // Keep the latest read current even when the view is the same: a read replaces the previous
      // read's element tokens, so clicking through the old ones would be refused as stale.
      const observed = this.build(snap);
      if (viewChangedApartFromNumbers(before, snap)) return observed;
    }
  }

  /** Re-read with backoff until the page's URL, title or content changes (focus alone doesn't count). */
  private async waitForPage(): Promise<ActOutcome> {
    const before: BrowserSnapshot = { page: this.page, outline: this.lastOutline };
    const key = pageKey(this.page.url);
    const started = performance.now();
    let backoff = 100;
    for (;;) {
      await sleep(Math.min(backoff, Math.max(0, started + PAGE_LOAD_BUDGET_MS - performance.now())));
      const snap = await this.snapshot();
      if (clickViewChanged(before, snap)) return { ok: true, obs: this.build(snap) };
      if (performance.now() - started >= PAGE_LOAD_BUDGET_MS) {
        this.waitedInVain.add(key);
        return { ok: true, message: "the page did not change", obs: this.build(snap) };
      }
      backoff = Math.min(backoff * 2, 400);
    }
  }

  async act(c: Candidate): Promise<ActOutcome> {
    // A click uses refs from the latest read: let a watch read still in flight finish first (an AX read
    // is fast; a semantic one is waited for only by clicks).
    this.watchChange = undefined;
    if (c.kind === "click" || (c.kind === "find_link" && this.axWarm)) {
      if (!(await this.settleWatch())) return { ok: false, retryable: true, message: "page changed before the click" };
    } else this.pendingRead = undefined;
    if (c.kind === "wait") return this.waitForPage();
    if (c.kind === "scroll_down" || c.kind === "scroll_up") {
      await cua.call("browser_pointer", {
        ...this.tab,
        action: "scroll",
        x: Math.round(this.bounds.width / 2),
        y: Math.round(this.bounds.height / 2),
        delta_y: (c.kind === "scroll_down" ? 1 : -1) * this.scrollPx(),
      });
      // One read: compare its outline with the last one to see whether the page moved, update the
      // position, then build the observation (header and scroll options reflect the new position).
      const snap = await this.read(false);
      const moved = String(snap.outline ?? "") !== this.lastOutline;
      if (moved) this.screensDown = Math.max(0, this.screensDown + (c.kind === "scroll_down" ? 1 : -1));
      else if (c.kind === "scroll_down") this.atBottom = true;
      return { ok: true, obs: this.build(snap) };
    }
    // The element Jev chose moved away or was replaced before the click: nothing was pressed; look again.
    const moved = (e: unknown): ActOutcome => {
      if (!(e instanceof TargetMoved)) throw e;
      // Cua's check right before the click: "covered" (something is over it), "ambiguous" (several match),
      // "gone" (not found where it was read, or not recognisable as that element).
      const why = e.message === "covered" ? "something was covering it" : e.message === "ambiguous" ? "several elements matched it"
        : "it wasn't found where the page was read";
      return { ok: false, retryable: true, message: `"${c.label}" was not clicked: ${why}; nothing was pressed` };
    };
    if (c.kind === "find_link") return this.linkClick(() => this.findLink(c.label).catch(moved));
    if (c.kind === "type" && c.input) return this.fill(c.label, c.input.text, c.input.submit);
    // The page may have been re-read since this candidate was built (watch); use the current ref.
    const click = async (): Promise<ActOutcome> => {
      try {
        const ref = this.current.get(c.id)?.ref;
        if (!ref) return { ok: false, retryable: true, message: `"${c.label}" is no longer on the page` };
        await this.clickRef(ref);
      } catch (e) {
        if (e instanceof TargetMoved) return moved(e);
        // AX tokens belong to the window's latest read; after any newer read, re-resolve the same option once.
        if (!(e instanceof CuaError) || !/stale_element_token/.test(JSON.stringify(e.payload))) throw e;
        this.build(await this.snapshot());
        const ref = this.current.get(c.id)?.ref;
        if (!ref) return { ok: false, retryable: true, message: `"${c.label}" is no longer on the page` };
        try { await this.clickRef(ref); } catch (e2) { return moved(e2); }
      }
      return { ok: true, obs: await this.observeAfterClick() };
    };
    return this.refs.find((r) => r.ref === this.current.get(c.id)?.ref)?.role === "link" ? this.linkClick(click) : click();
  }

  /** A link click: if it opened a new tab, the surface now works there, and says so. */
  private async linkClick(click: () => Promise<ActOutcome>): Promise<ActOutcome> {
    this.linkTabs = await this.restTabs;
    this.followed = false;
    try {
      const out = await click();
      return out.ok && this.followed ? { ...out, newTab: this.page.title || this.page.url || "a new page" } : out;
    } finally {
      this.linkTabs = undefined;
    }
  }

  /** The window's tab URLs, in Cua's order (for newTab); undefined when they can't be read. */
  private async tabUrls(): Promise<string[] | undefined> {
    const b = await cua.call<{ status: string; tabs?: { url?: string }[] }>("get_browser_state", { pid: this.pid, window_id: this.windowId })
      .catch(() => undefined);
    return b?.status === "ok" && b.tabs ? b.tabs.map((t) => t.url ?? "") : undefined;
  }

  /** The tab opened since `before`, once it has an address. */
  private async openedTab(before: string[]): Promise<Tab | undefined> {
    const b = await cua.call<{ status: string; target_id?: string; tabs?: { tab_id: string; url?: string; active?: boolean | null }[] }>(
      "get_browser_state", { pid: this.pid, window_id: this.windowId }).catch(() => undefined);
    const tab = b?.status === "ok" && b.target_id && b.tabs ? newTab(before, b.tabs) : undefined;
    return tab && { target_id: b!.target_id!, tab_id: tab.tab_id };
  }

  frameOf(c: Candidate): Frame | undefined {
    if (c.kind === "type") {
      const want = c.label.toLowerCase();
      return this.refs.find((r) => r.actions?.includes("type") && (clean(r.name ?? "") || "(unnamed)").toLowerCase() === want)?.frame;
    }
    const ref = this.current.get(c.id)?.ref ?? c.ref;
    return ref ? this.refs.find((r) => r.ref === ref)?.frame : undefined;
  }

  /** A watch read still in flight when Jev decided becomes the window's latest AX read; use it. */
  private async settleWatch(): Promise<boolean> {
    const pending = this.pendingRead;
    this.pendingRead = undefined;
    if (!pending) return true;
    const snap = await pending;
    if (snap === "failed" || snap.page?.url !== this.page.url) return false;
    this.build(snap);
    return true;
  }

  /** AX element tokens look like `s0000004b:1069`; semantic page refs like `p76:0`. */
  private isAxRef(ref: string): boolean {
    return /^s[0-9a-f]+:\d+$/.test(ref);
  }

  private async clickRef(ref: string, offscreen = false): Promise<void> {
    if (this.isAxRef(ref)) {
      // In view: a trusted click where it is drawn. Pages that act on pointer events ignore AXPress
      // (YouTube's "Save to playlist" closed its menu and opened nothing, Dec 16).
      if (!offscreen && await this.pointerClick(ref)) return;
      // AXPress through the window: background, works on off-screen elements too.
      await cua.call("click", { pid: this.pid, window_id: this.windowId, element_token: ref, post_action_wait: "none" }); // we read the page next
      return;
    }
    if (!offscreen) {
      try {
        await cua.call("browser_click", { ...this.tab, ref });
        return;
      } catch (e) {
        // Trusted input refuses when something covers the element or it is outside the viewport.
        if (!(e instanceof CuaError) || !/trust_unavailable/.test(JSON.stringify(e.payload))) throw e;
      }
    }
    // Off-screen links require the explicit background route. No direct URL navigation and no foreground input.
    await cua.call("browser_click", { ...this.tab, ref, input_route: "dom_event" });
  }

  /** Trusted click at the centre of an AX element in the viewport. Cua scales the point to CSS px
   * (browser_click `viewport_width`, jevdrive's build; a daemon without it would click off by the page
   * zoom, so it is not used there). False when it can't be used here; the caller presses it. */
  private async pointerClick(token: string): Promise<boolean> {
    const r = this.refs.find((x) => x.ref === token), f = r?.frame, v = this.viewport;
    if (!f || !v || f.w <= 1 || f.h <= 1 || !(await cua.accepts("browser_click", "viewport_width"))) return false;
    const x = f.x + f.w / 2 - v.x, y = f.y + f.h / 2 - v.y;
    if (x < 0 || y < 0 || x > v.w || y > v.h) return false;
    // The point is from the last read; Cua checks right before the click that it still presses this
    // element (name, and URL for a link), follows it if it moved, and sends nothing if it is gone.
    // Its box too, so a card a script makes clickable (no button or link inside it carries the name) is
    // still recognised: the name check alone refused X's notifications as gone (Dec 22).
    const expect = r?.name && (await cua.accepts("browser_click", "expect"))
      ? { name: r.name, ...(r.url && /^https?:/i.test(r.url) ? { href: r.url } : {}),
          ...(this.stillRead && await cua.accepts("browser_click", "expect.still") ? { still: true } : {}),
          ...(await cua.accepts("browser_click", "expect.frame") ? { frame: { x: f.x - v.x, y: f.y - v.y, w: f.w, h: f.h } } : {}) }
      : undefined;
    try {
      if (process.env.JEVDRIVE_TRACE) process.stderr.write(`pointer click ${token} at ${Math.round(x)},${Math.round(y)} (frame ${f.x},${f.y} ${f.w}x${f.h})\n`);
      const res = await cua.call<{ effect?: string; error?: { code?: string; hint?: string; detail?: { target_check?: string } } }>("browser_click",
        { ...this.tab, x, y, viewport_width: v.w, ...(expect ? { expect } : {}) });
      // Refusals come back as an action result, not an error: nothing was sent.
      if (res?.effect === "refused") {
        if (res.error?.code === "browser_ref_stale") {
          throw new TargetMoved(res.error.detail?.target_check ?? /\((gone|covered|ambiguous)\)/.exec(res.error.hint ?? "")?.[1] ?? "gone");
        }
        return false; // e.g. trusted input unavailable: AXPress instead
      }
      return true;
    } catch (e) {
      // Trusted input refuses when it can't stay in the background, or for a page-owned dialog.
      if (e instanceof CuaError) return false;
      throw e;
    }
  }

  /** Element token of the link named `label` in the page (and section), or undefined to fall back.
   * Several links with the same name and the same tooltip go to the same place: take the first. */
  private async axLink(label: string, section?: string): Promise<string | undefined> {
    const s = await cua.call<{ snapshot_id?: string; tree_markdown?: string }>("get_window_state", {
      pid: this.pid, window_id: this.windowId, include_screenshot: false, query: label, max_elements: 3000,
    });
    const rows = parseTree(s.tree_markdown ?? "");
    const page = rows.find((r) => r.role === "AXWebArea")?.title;
    if (!s.snapshot_id || !page) return undefined;
    const key = linkLabelKey(label);
    const hits = rows.filter((r) => r.role === "AXLink" && r.actions.includes("press") && r.ancestors.includes(page) &&
      linkLabelKey(r.title ?? "") === key && (!section || r.ancestors.some((a) => linkLabelKey(a) === linkLabelKey(section))));
    const tree = s.tree_markdown ?? "";
    const help = (i: number) => new RegExp(`\\[${i}\\] AXLink[^\\n]*?help="([^"]*)"`).exec(tree)?.[1] ?? "";
    if (!hits.length || hits.some((h) => help(h.index) !== help(hits[0]!.index))) return undefined;
    return `${s.snapshot_id}:${hits[0]!.index}`;
  }

  /** Scroll the one link with this exact name and href into view and return its ref from a fresh viewport
   * read; undefined when it isn't unique, Cua can't (older builds), or the read doesn't show it. */
  private async revealLink(name: string, href: string): Promise<string | undefined> {
    // An action result: suspected_noop when no unique rendered link matched (nothing scrolled).
    const r = await cua.call<{ effect?: string }>("browser_pointer", { ...this.tab, action: "reveal_link", name, href })
      .catch(() => undefined);
    if (!r?.effect || r.effect === "suspected_noop") return undefined;
    const snap = await this.snapshot();
    if (snap === NAVIGATING_SNAPSHOT || pageKey(snap.page?.url) !== pageKey(this.page.url)) return undefined;
    this.build(snap);
    this.screensDown = Math.max(this.screensDown, 1); // no longer at the top
    const want = linkLabelKey(name);
    const hits = (snap.refs ?? []).filter((r) => r.role === "link" && r.url === href && linkLabelKey(r.name ?? "") === want &&
      r.visibility === "in_viewport" && this.isAxRef(r.ref));
    return hits.length === 1 ? hits[0]!.ref : undefined;
  }

  private async findLink(label: string): Promise<ActOutcome> {
    const listed = this.offscreenLinks.get(linkLabelKey(label));
    if (listed && !listed.ref) {
      // Known from the page's link list, not read through AX: bring exactly that link (name and href, unique)
      // into view, read the viewport and click it there (~0.1 s; finding it with an AX query read is ~0.3 s).
      const ref = listed.href ? await this.revealLink(listed.name, listed.href) : undefined;
      if (ref) {
        await this.clickRef(ref);
        return { ok: true, message: "clicked the link further down the page", obs: await this.observeAfterClick() };
      }
      const viaAx = this.axWarm ? await this.axLink(label).catch(() => undefined) : undefined;
      if (viaAx) {
        await cua.call("click", { pid: this.pid, window_id: this.windowId, element_token: viaAx, post_action_wait: "none" });
        return { ok: true, message: "clicked the off-screen link", obs: await this.observeAfterClick() };
      }
    } else if (listed?.ref) {
      try {
        await this.clickRef(listed.ref);
      } catch (e) {
        if (!(e instanceof CuaError) || !/stale_element_token/.test(JSON.stringify(e.payload))) throw e;
        this.build(await this.snapshot());
        const ref = this.offscreenLinks.get(linkLabelKey(label))?.ref;
        if (!ref) return { ok: true, message: `the link ${JSON.stringify(label)} is no longer on the page`, obs: await this.observe() };
        await this.clickRef(ref);
      }
      return { ok: true, message: "clicked the off-screen link", obs: await this.observeAfterClick() };
    }
    const key = pageKey(this.page.url);
    if (!this.canLookUp(key, label)) return { ok: false, message: "that page-wide link lookup is no longer available" };
    const first = !this.linkLookups.has(key);
    const attempt: { label: string; missedOutline?: string } = { label };
    this.linkLookups.set(key, attempt); // consume the attempt before querying; only a first clean miss can reopen it
    const refresh = async (message: string): Promise<ActOutcome> => ({ ok: true, message, obs: await this.observe() });
    const missing = (message: string) => {
      if (first) attempt.missedOutline = this.lastOutline;
      return refresh(message);
    };
    // Fast path: Chrome's accessibility tree, queried by label (~250 ms on a long Wikipedia article vs
    // ~2.4 s for the semantic query below), clicked by AXPress. Only links inside the page's web area
    // (never the tab strip or menus), and inside the named section when the goal names one.
    const section = this.scopedLink?.section;
    await this.warming; // turning AX on is already under way; a semantic query would cost about as much
    const viaAx = this.axWarm ? await this.axLink(label, section).catch(() => undefined) : undefined;
    if (viaAx) {
      await cua.call("click", { pid: this.pid, window_id: this.windowId, element_token: viaAx, post_action_wait: "none" });
      return { ok: true, message: `clicked the link${section ? ` in section ${JSON.stringify(section)}` : ""}`, obs: await this.observeAfterClick() };
    }
    const readScope = (scope: { query: string } | { scope_ref: string }) =>
      cua.call<BrowserSnapshot>("get_browser_state", { ...this.tab, snapshot_format: "semantic_v2", ...scope });
    const complete = (s: BrowserSnapshot, scope: string) => s.status === "ok" && s.snapshot?.scope === scope && s.snapshot.complete === true;
    let result: BrowserSnapshot;
    try {
      result = await readScope({ query: section ?? label });
      if (!complete(result, "query")) return refresh("link lookup was incomplete; no click sent");
      if (pageKey(result.page?.url) !== key) return refresh("the page changed during link lookup");
      if (section) {
        const sections = matchPageSection(result.content_refs ?? [], section);
        if (!sections.length) return missing("the named section was not found; no click sent");
        if (sections.length !== 1) return refresh("multiple matching sections found; no click sent");
        const sectionUrl = result.page?.url;
        result = await readScope({ scope_ref: sections[0]! });
        if (!complete(result, "subtree")) return refresh("the section read was incomplete; no click sent");
        if (result.page?.url !== sectionUrl) return refresh("the page changed during section lookup");
      }
    } catch (e) {
      if (!(e instanceof CuaError)) throw e;
      return refresh("link lookup unavailable");
    }
    const match = matchPageLink(result.refs ?? [], label);
    if (match.kind === "missing") return missing("no exact actionable link found; viewport controls and scrolling are still available");
    if (match.kind !== "unique") return refresh("multiple exact links found; no click sent");
    // The lookup replaced the previous snapshot. Click only a fresh ref returned by that exact lookup.
    const hit = match.ref;
    await this.clickRef(hit.ref, hit.visibility === "offscreen");
    return {
      ok: true,
      message: `clicked the unique link${section ? ` in section ${JSON.stringify(section)}` : ""}${hit.visibility === "offscreen" ? " off-screen" : ""}`,
      obs: await this.observeAfterClick(),
    };
  }

  /** Type caller-supplied text into the one visible field with this name (as listed in `fields`). */
  /** The page viewport on screen, from the last AX read (refs' frames are in the same points). */
  private viewport?: { x: number; y: number; w: number; h: number };

  /** Type into the field found by the AX read, addressed by where it is: one call, no semantic query
   * (that costs ~2 s on a logged-in YouTube). jevdrive's Cua build only (browser_type `at`); undefined
   * when it can't be used here, so the caller takes the longer path. */
  private async typeAt(ref: Ref, text: string, submit: boolean): Promise<"done" | undefined> {
    const f = ref.frame, v = this.viewport;
    if (!f || !v || !this.isAxRef(ref.ref) || f.w <= 1 || f.h <= 1) return undefined;
    const at = { x: f.x + f.w / 2 - v.x, y: f.y + f.h / 2 - v.y, viewport_width: v.w };
    if (at.x < 0 || at.y < 0 || at.x > v.w || at.y > v.h) return undefined;
    // Enter as a key of its own: a "\n" at the end of the text is a line break in a multi-line field, so a chat
    // message was written, never sent, and reported done (Dec 23). In the same call where the driver can.
    const together = submit && await cua.accepts("browser_type", "submit");
    const unsure = "typed it, but couldn't confirm that Enter went through";
    const r = await cua.call<{ effect?: string; summary?: string }>("browser_type",
      { ...this.tab, at, text, replace: true, ...(together ? { submit: true } : {}) }).catch((e) => {
        // Unless the driver refused (then nothing was sent), Enter may have gone through: never type it again.
        if (together && !(e instanceof CuaError && (e.payload as { effect?: string })?.effect === "refused")) throw new Error(unsure);
        return undefined;
      });
    if (r?.effect === "suspected_noop") throw new Error(`typed into the field, but it does not show the text afterwards; nothing was submitted`);
    // Submitted, whatever the read-back says (a field that already held this text can't confirm it). The driver says so
    // only in its summary: its answer has no field for it, and every search and message got a second Enter (Dec 25).
    if (together && / and pressed Enter\b/.test(r?.summary ?? "")) return "done";
    if (together && r && r.effect !== "refused") throw new Error(unsure);
    if (r?.effect === "confirmed") {
      if (submit) refused(await cua.call("browser_type", { ...this.tab, at, text: "\n", mode: "keystrokes" }), clean(ref.name ?? ""));
      return "done";
    }
    return undefined;
  }

  private async fill(field: string, text: string, submit: boolean): Promise<ActOutcome> {
    const matches = this.refs.filter((r) => r.actions?.includes("type") && NEAR_VIEWPORT.has(r.visibility ?? "") &&
      (clean(r.name ?? "") || "(unnamed)") === field);
    if (matches.length !== 1) {
      return { ok: false, message: matches.length ? `several visible text fields are named "${field}"` : `the text field "${field}" is no longer on the page` };
    }
    try {
      if (await this.typeAt(matches[0]!, text, submit)) return { ok: true, obs: await this.observeAfterClick() };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message.slice(0, 300) : String(e) };
    }
    const ref = this.isAxRef(matches[0]!.ref) ? (await this.semanticField(field))?.ref : matches[0]!.ref;
    if (!ref) return { ok: false, message: `the text field "${field}" could not be addressed for typing` };
    try {
      await this.typeInto(field === "(unnamed)" ? "" : field, ref, text, submit);
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message.slice(0, 300) : String(e) };
    }
    return { ok: true, obs: await this.observeAfterClick() };
  }

  async type(text: string, opts: { field?: string; submit?: boolean }): Promise<string> {
    const editable = this.refs.filter((r) => r.actions?.includes("type"));
    let target: Ref | undefined;
    if (opts.field) {
      const want = opts.field.replace(/^[a-z]+:/, "").toLowerCase();
      target =
        editable.find((r) => clean(r.name ?? "").toLowerCase() === want) ??
        editable.find((r) => clean(r.name ?? "").toLowerCase().includes(want));
    } else if (editable.length === 1) {
      target = editable[0];
    }
    if (!target) {
      const names = editable.map((r) => clean(r.name ?? "(unnamed)"));
      throw new Error(
        opts.field
          ? `no text field named like "${opts.field}" on the page; fields: ${JSON.stringify(names)}`
          : `say which field to type into; fields on the page: ${JSON.stringify(names)}`,
      );
    }
    const ref = this.isAxRef(target.ref) ? (await this.semanticField(clean(target.name ?? "")))?.ref : target.ref;
    if (!ref) throw new Error(`the field "${clean(target.name ?? "")}" could not be addressed for typing`);
    // No wait here: the next decision is watched, so a page still navigating is seen as changing.
    await this.typeInto(clean(target.name ?? ""), ref, text, !!opts.submit);
    return `the field "${clean(target.name ?? "")}"`;
  }

  /** Replace the field's text; Enter as a real key press. A "\n" in inserted text is a line break in a
   * multi-line search box (Brave Search, Google: textareas) and submits nothing. */
  private async typeInto(name: string, ref: string, text: string, submit: boolean): Promise<void> {
    // One call: browser_type focuses the field itself, and jevdrive's Cua build reports whether the field
    // holds the text afterwards (text_present). Without that report, or when the field won't take focus
    // as found (a field that re-renders on focus), use the longer path below.
    // jevdrive's Cua build reads the field back in the same call: effect "confirmed" (it holds the text)
    // or "suspected_noop" (it doesn't); upstream Cua says "unverifiable".
    const fast = await cua.call<{ effect?: string }>("browser_type", { ...this.tab, ref, text, replace: true })
      .catch((e) => {
        if (e instanceof CuaError && /browser_input_trust_unavailable|browser_ref_stale|browser_action_unavailable/.test(JSON.stringify(e.payload))) return undefined;
        throw e;
      });
    if (fast?.effect === "suspected_noop") throw new Error(`typed into the field "${name}", but it does not show the text afterwards; nothing was submitted`);
    if (fast?.effect === "confirmed") {
      if (submit) refused(await cua.call("browser_type", { ...this.tab, ref, text: "\n", mode: "keystrokes" }), name);
      return;
    }
    // The click focuses the field (browser_type types at the caret). A focused search box can stop
    // declaring a click (Brave Search: browser_action_unavailable), and a click can re-render the field
    // (Brave Search's textarea), leaving the old ref on a detached node that still "accepts" the text.
    // So look the field up again after the click, and read the text back after typing (Cua's typing
    // result is "unverifiable").
    await cua.call("browser_click", { ...this.tab, ref }).catch((e) => {
      if (!(e instanceof CuaError) || !/browser_action_unavailable/.test(JSON.stringify(e.payload))) throw e;
    });
    // Every read mints new refs and retires the old ones, so each call uses the ref of the read before it.
    let live = name ? (await this.semanticField(name))?.ref ?? ref : ref;
    refused(await cua.call("browser_type", { ...this.tab, ref: live, text, replace: true }), name);
    if (name) {
      const after = await this.semanticField(name);
      if (typeof after?.value === "string" && !after.value.includes(text)) {
        throw new Error(`typed into the field "${name}", but it does not show the text afterwards; nothing was submitted`);
      }
      live = after?.ref ?? live;
    }
    if (submit) refused(await cua.call("browser_type", { ...this.tab, ref: live, text: "\n", mode: "keystrokes" }), name);
  }

  async screenshot(path: string): Promise<string | undefined> {
    try {
      // Only the image is wanted. With semantic_v2 the same call read the whole page first: 13–23 s on
      // a Wikipedia article (measured Dec 2), and every browser handoff paid it. Still the tab only.
      const { images } = await cua.callWithImages("get_browser_state", { ...this.tab, include_screenshot: true });
      if (!images[0]?.dataBase64) return undefined;
      await write(path, Buffer.from(images[0].dataBase64, "base64"));
      return path;
    } catch {
      return undefined;
    }
  }

  /** An empty new tab: nothing in it to keep. */
  async blank(): Promise<boolean> {
    const s = await cua.call<{ tabs?: { tab_id: string; url?: string }[] }>("get_browser_state", { pid: this.pid, window_id: this.windowId });
    return /^(about:blank|[a-z]+:\/\/(newtab|new-tab-page|startpage)\/?)$/i.test(s.tabs?.find((t) => t.tab_id === this.tab.tab_id)?.url ?? "");
  }

  /** The page as it looks, and how many of its own (CSS) pixels one picture pixel is: what draw() takes. */
  async picture(): Promise<{ png: Buffer; width: number; cssWidth: number } | undefined> {
    const { json, images } = await cua.callWithImages<{ screenshot?: { width: number; viewport_css_width: number } }>(
      "get_browser_state", { ...this.tab, include_screenshot: true });
    if (!images[0]?.dataBase64 || !json.screenshot) return undefined;
    return { png: Buffer.from(images[0].dataBase64, "base64"), width: json.screenshot.width, cssWidth: json.screenshot.viewport_css_width };
  }

  /** Input for a canvas, which has no elements to press: keys, clicks, drags and text, in page (CSS) pixels. It goes
   * to this tab only and needs no focus, so it works with the window behind others. Never repeated on failure. */
  async draw(steps: DrawStep[]): Promise<void> {
    if (!(await cua.accepts("browser_pointer", "steps"))) throw new NeedsUserError("Drawing needs a newer Poltergeist: run `jevdrive setup` to update it.");
    const r = await cua.call<{ effect?: string; error?: { hint?: string } }>("browser_pointer", { ...this.tab, action: "draw", steps });
    if (r?.effect === "refused" || r?.error) throw new Error(`couldn't draw that: ${r.error?.hint ?? "refused"}`);
  }

  async alive(): Promise<boolean> {
    try {
      const snap = await cua.call<{ status: string }>("get_browser_state", { ...this.tab });
      return snap.status === "ok";
    } catch {
      return false;
    }
  }

  ref(): SurfaceRef {
    return {
      kind: "browser",
      browser: this.app.bundleId,
      mode: this.mode,
      pid: this.pid,
      window_id: this.windowId,
      title: this.page.title ?? "",
      url: this.page.url,
      ...(this.exactNewTab ? { exact_new_tab: true } : {}),
    };
  }
}

async function waitForWindow(pid: number, title?: string, exact?: { windowId: number; appName: string }, skip?: Set<number>): Promise<any> {
  // list_windows costs ~5 ms: poll often, a window retitled by a just-finished navigation shows up quickly.
  for (let i = 0; i < 150; i++) {
    const { windows } = await cua.call<{ windows: any[] }>("list_windows", { pid });
    if (exact) {
      // Rebinding a known window: that window of that app or nothing (no waiting, no other window).
      const w = windows.find((x) => x.window_id === exact.windowId && x.app_name === exact.appName);
      if (!w) throw new Error(`window ${exact.windowId} of ${exact.appName} (pid ${pid}) is gone`);
      return w;
    }
    // Page windows have titles; the browser's untitled helper windows (Brave's link-status bubble, 287x22,
    // comes to the front when the app is activated) never hold a tab.
    const w = cua.pickWindow(windows.filter((x) => !skip?.has(x.window_id) && x.title), title?.toLowerCase());
    if (w) return w;
    await sleep(50);
  }
  throw new Error(`no Chrome window found (pid ${pid}${title ? `, title like "${title}"` : ""})`);
}

/**
 * Pick the browser's window and bind it to a browser target. A just-launched Chrome can refuse
 * ("could not prove this page belongs to that window") while its windows settle, so each retry
 * re-lists the windows. For the user's Chrome, run the browser_prepare call Cua asks for, once.
 */
async function attach(
  pid: number,
  mode: BrowserMode,
  title?: string,
  browserName = "browser",
  /** Bind the tab showing this URL (a tab we just opened), not whatever tab was active before. */
  wantUrl?: string,
  /** Only this window (resuming a run on the user's own browser). */
  exact?: { windowId: number; appName: string },
  /** Choose the tab (default: the one at wantUrl, else the selected one). */
  pick?: (tabs: { tab_id: string; url?: string; active?: boolean | null }[]) => { tab_id: string } | undefined,
): Promise<{ win: any; tab: Tab; tabs: { tab_id: string; url?: string }[] }> {
  // Cua approves one window per session: binding another one is refused as browser_binding_stale
  // ("approve the existing profile again"). So prepare once per window, as Cua asks.
  const prepared = new Set<number>();
  const notBrowser = new Set<number>(); // the browser's popups ("Translate this page?"): Cua refuses them as targets
  for (let i = 0; ; i++) {
    const win = await waitForWindow(pid, title, exact, notBrowser);
    try {
      const b = await cua.call<{
        status: string;
        mutation_allowed?: boolean;
        target_id?: string;
        tabs?: { tab_id: string; url?: string; title?: string; active?: boolean | null }[];
      }>("get_browser_state", { pid, window_id: win.window_id });
      if (b.status !== "ok" || !b.mutation_allowed) throw new CuaError("get_browser_state", b);
      const tabs = b.tabs ?? [];
      let tab = pick ? pick(tabs) : selectBrowserTab(tabs, wantUrl, win.title);
      if (!pick && !wantUrl && !tab && tabs.length && tabs.every(t => t.active == null)) {
        // Cua infers selection from window titles. When those aren't unique, use the
        // visible web area's full URL in this exact window, never the first tab.
        const ax = await cua.call<AxRead>("get_window_state", {
          pid, window_id: win.window_id, include_screenshot: false, tree_format: "elements",
          max_elements: PROBE_ELEMENTS, timeout_ms: 1000,
        });
        const web = ax.elements?.find(e => e.role === "AXWebArea" && e.in_web_content);
        if (web?.url && /^https?:\/\//i.test(web.url)) tab = selectBrowserTab(tabs, web.url);
        if (!tab && exact) {
          if (process.env.JEVDRIVE_TRACE) {
            const titles = tabs.filter(t => t.title && windowShowsTitle(win.title ?? "", t.title)).length;
            const urls = web?.url ? tabs.filter(t => canonicalUrl(t.url) === canonicalUrl(web.url)).length : "unavailable";
            process.stderr.write(`cua selection unresolved: ${tabs.length} tabs, title matches=${titles}, AX URL matches=${urls}\n`);
          }
          throw new NeedsUserError(`I couldn't identify the selected ${browserName} tab. I left the tabs unchanged.`);
        }
      }
      if (!b.target_id || !tab?.tab_id) {
        throw new Error(pick
          ? "the opened page could not be told apart from another tab already showing it; select that tab in the browser and run without url (the current tab)"
          : wantUrl ? "the requested URL does not identify a unique tab" : `could not prove which ${browserName} tab is selected`);
      }
      return { win, tab: { target_id: b.target_id, tab_id: tab.tab_id }, tabs: b.tabs ?? [] };
    } catch (e) {
      if (e instanceof NeedsUserError) throw e;
      const payload: any = e instanceof CuaError ? e.payload : undefined;
      if (!exact && payload?.refusal?.code === "browser_wrong_target_refused" && !notBrowser.has(win.window_id)) {
        // A popup ("Translate this page?") is not a page window: try the next window. With no other
        // window to try (e.g. the wanted one is minimized), say what Cua said.
        const { windows } = await cua.call<{ windows: any[] }>("list_windows", { pid });
        const others = windows.filter((x) => x.window_id !== win.window_id && !notBrowser.has(x.window_id));
        if (!cua.pickWindow(others, title?.toLowerCase())) {
          throw new Error(`could not attach to ${browserName}'s window ${JSON.stringify(win.title ?? "")} (is it minimized or on another Space?): ${payload.refusal.message}`);
        }
        notBrowser.add(win.window_id);
        i--; // not a failed attempt: that window was never a page window
        continue;
      }
      const next = payload?.refusal?.code === "browser_binding_stale"
        ? { tool: "browser_prepare", arguments: { pid, window_id: win.window_id, strategy: { kind: "existing_profile" } } }
        : payload?.detail?.next_call ?? payload?.next_call;
      if (mode === "mine" && !prepared.has(win.window_id) && next?.tool === "browser_prepare") {
        prepared.add(win.window_id);
        const args = typeof next.arguments === "string" ? JSON.parse(next.arguments) : next.arguments;
        const prepare = async (extra: Record<string, unknown> = {}) => {
          try {
            return await cua.call("browser_prepare", { ...args, ...extra });
          } catch (prepErr) {
            return prepErr instanceof CuaError ? prepErr.payload : { refusal: { message: String(prepErr) } };
          }
        };
        let prep: any = await prepare();
        // The consent prompt needs the browser in front. "mine" means the user chose their own browser,
        // so allow it to come forward once for a new connection (Cua restores the previous app after).
        if (prep?.status !== "ok" && /background_unavailable|in front|foreground/i.test(JSON.stringify(prep?.refusal ?? prep))) {
          prep = await prepare({ delivery_mode: "foreground" });
        }
        if (prep?.status !== "ok" && prep?.prepared !== true) throw new NeedsUserError(mineRefusal(prep, browserName));
        continue;
      }
      if (payload?.refusal?.code && /consent|setup|grant/.test(payload.refusal.code)) throw new NeedsUserError(mineRefusal(payload, browserName));
      // A just-opened window or tab can be refused or missing for a moment: three retries, backing off.
      if (i >= 3) {
        throw new Error(`could not bind the ${browserName} window after retries: ${(e instanceof Error ? e.message : String(e)).slice(0, 600)}`);
      }
      await sleep(250 * 2 ** i);
    }
  }
}

/** Cua refused a click because the element it was aimed at is no longer there (see pointerClick). */
class TargetMoved extends Error {}

export const NeedsUserError = cua.NeedsUserError;

/** Start the daemon through LaunchServices so macOS attributes its permissions to CuaDriver.app, not the terminal. */
const START_DAEMON = "`jevdrive setup --own-browser` (it restarts the daemon with access to your browser and checks it)";

function mineRefusal(p: any, name = "your browser"): string {
  const r = p?.refusal ?? {};
  // macOS 27+: Cua may not read the browser's profile folder. Verified fix: the per-app grant for this
  // browser only (no Full Disk Access).
  if (r.code === "browser_route_unavailable" && r.detail?.resource === "browser_profile") {
    return (
      `could not attach to ${name}: macOS is blocking ${cua.DAEMON_APP_NAME} from reading ${name}'s profile folder. ` +
      `Allow it for ${name} only: open the "access was blocked" notification (Manage), or System Settings → Privacy & Security, ` +
      `and turn on ${name} for ${cua.DAEMON_APP_NAME}. Then restart the daemon: ${START_DAEMON}. (Cua: ${r.message ?? r.code})`
    ).slice(0, 900);
  }
  // Only Cua's explicit missing-grant reason: other refusals say "grant" too (macOS 27's Full Disk Access
  // refusal: "needs Full Disk Access or a per-app grant"), and restarting the daemon does not fix those.
  if (r.detail?.reason === "launch_grant_required" || /--grant existing-profile/.test(r.message ?? "")) {
    return (
      `using your own ${name} needs a one-time permission for Cua: restart its daemon with the existing-profile grant ` +
      `(${START_DAEMON}). The browser will then ask "Allow remote debugging?" ` +
      "once per connection. Or use browser \"isolated\" (a fresh profile without your logins)."
    );
  }
  if (r.code === "browser_consent_revoked") return `${name}'s "Allow remote debugging?" prompt was cancelled.`;
  if (r.detail?.reason === "browser_consent_unanswered") return `${name}'s "Allow remote debugging?" prompt was not answered in time.`;
  // Anything else: Cua's own words (they say what to fix), not a guess.
  const hint = r.detail?.hint && !String(r.message ?? "").includes(r.detail.hint) ? ` ${r.detail.hint}` : "";
  return `could not attach to ${name}${r.code ? ` (${r.code})` : ""}: ${r.message ? r.message + hint : JSON.stringify(p).slice(0, 400)}`;
}

let openTabTool: Promise<boolean> | undefined;
/** Does the daemon have browser_open_tab (jevdrive's Cua build)? */
function hasOpenTab(): Promise<boolean> {
  openTabTool ??= cua.listTools().then((names) => names.includes("browser_open_tab"));
  return openTabTool;
}

/** Setup check: can jevdrive attach to the user's own running browser? Opens no tab, changes no page. */
export async function checkOwnBrowser(name?: string): Promise<{ ok: boolean; browser?: string; message: string; needsUser?: boolean }> {
  const app = resolveBrowser(name) ?? (await frontmostRunningBrowser());
  if (!app) return { ok: false, message: "no Chromium browser (Chrome, Brave, Edge, ...) is running; open yours, then re-run this check" };
  const pid = await runningBrowserWithWindow(app);
  if (!pid) return { ok: false, browser: app.name, message: `${app.name} has no open window; open one, then re-run this check` };
  try {
    await attach(pid, "mine", undefined, app.name, undefined, undefined, (tabs) => tabs[0]);
    return { ok: true, browser: app.name, message: `jevdrive can use ${app.name}` };
  } catch (e) {
    return { ok: false, browser: app.name, message: e instanceof Error ? e.message : String(e), needsUser: e instanceof NeedsUserError };
  }
}

async function launchBrowser(b: BrowserApp): Promise<number> {
  const r = await cua.call<{ pid?: number }>("launch_app", { bundle_id: b.bundleId });
  if (!Number.isSafeInteger(r?.pid) || r.pid! < 1) {
    throw new Error(`${b.name} did not report a running process (it may still be starting); try again. (Cua: ${JSON.stringify(r).slice(0, 300)})`);
  }
  return r.pid!;
}

async function runningBrowserWithWindow(b: BrowserApp): Promise<number | undefined> {
  const procs = (await cua.runningApps()).filter((a) => a.bundle_id === b.bundleId && (a.pid ?? 0) > 0);
  if (procs.length !== 1) return undefined;
  const { windows } = await cua.call<{ windows: any[] }>("list_windows", { pid: procs[0]!.pid });
  return windows.some((w) => w.layer === 0) ? procs[0]!.pid : undefined;
}

async function appOfPid(pid: number): Promise<BrowserApp | undefined> {
  const { windows } = await cua.call<{ windows: any[] }>("list_windows", { pid });
  const name = windows.find((w) => w.app_name)?.app_name;
  return CHROMIUM_BROWSERS.find((b) => b.name === name);
}

const canonicalUrl = (url?: string) => {
  if (!url) return undefined;
  try { return new URL(url).href; }
  catch { return undefined; }
};

/**
 * The tab just opened, from the window's tab URLs before (`before`) and now. Cua lists tabs in the
 * browser's internal order (not the tab strip's), and a new tab lands anywhere in it; tab ids change on
 * every read, and `active` is null while the browser is in the background. So: the one URL that is on
 * one more tab than before (the tab after any redirect), with every other tab unchanged. A tab that has
 * no address yet is not ready. Several tabs at that URL: its position in the list decides if only one
 * fits; otherwise undefined (never guess between the user's identical tabs).
 */
export function newTab<T extends { url?: string; active?: boolean | null }>(before: readonly string[], tabs: readonly T[]): T | undefined {
  if (tabs.length !== before.length + 1) return undefined;
  const now = tabs.map((t) => t.url ?? "");
  const left = [...before];
  const added: string[] = [];
  for (const u of now) {
    const k = left.indexOf(u);
    if (k === -1) added.push(u);
    else left.splice(k, 1);
  }
  const url = added[0];
  if (added.length !== 1 || left.length !== 0 || !url || /^(about:blank|chrome:\/\/newtab\/?)$/.test(url)) return undefined;
  const same = tabs.filter((t) => (t.url ?? "") === url);
  if (same.length === 1) return same[0];
  const fits: number[] = [];
  for (let i = 0; i < tabs.length; i++) {
    if (now[i] === url && now.slice(0, i).every((u, k) => u === before[k]) && now.slice(i + 1).every((u, k) => u === before[i + k])) fits.push(i);
  }
  const active = same.filter((t) => t.active === true);
  if (active.length === 1) return active[0];
  return fits.length === 1 ? tabs[fits[0]!] : undefined;
}

/** No first-tab fallback when the driver cannot prove selection, and no URL prefix matches. */
export function selectBrowserTab<T extends { url?: string; title?: string; active?: boolean | null }>(
  tabs: readonly T[],
  wantUrl?: string,
  /** The window's title is its selected tab's title: proof of selection when the browser reports none (in the background). */
  windowTitle?: string,
): T | undefined {
  const want = canonicalUrl(wantUrl);
  if (wantUrl) {
    const matches = want ? tabs.filter((t) => canonicalUrl(t.url) === want) : [];
    return matches.length === 1 ? matches[0] : undefined;
  }
  const active = tabs.filter((t) => t.active === true);
  if (active.length === 1) return active[0];
  if (tabs.some((t) => t.active === false) || !windowTitle) return undefined; // the browser said, and not one tab
  const titled = tabs.filter((t) => t.title !== undefined && windowShowsTitle(windowTitle, t.title));
  return titled.length === 1 ? titled[0] : undefined;
}

/** A window title shows its tab's title, with a sound indicator appended ("… 🔊") and a long title
 * shortened in the middle ("start…end"). */
export function windowShowsTitle(windowTitle: string, tabTitle: string): boolean {
  const w = windowTitle.replace(/(?:\s*[\u{1F507}-\u{1F50A}\u{1F4F9}\u{1F3A4}])+\s*$/u, "").trim();
  const t = tabTitle.trim();
  const cut = w.indexOf("\u2026");
  if (cut === -1) return w === t;
  const [head, tail] = [w.slice(0, cut), w.slice(cut + 1)];
  return t.length > head.length + tail.length && t.startsWith(head) && t.endsWith(tail);
}

/** Cua can answer an action without an error but with effect "refused" (a stale ref, a field that
 * won't take focus): nothing was typed. That is a failure, never "typed". */
function refused(r: { effect?: string; error?: { code?: string } } | undefined, field: string): void {
  if (r?.effect === "refused") throw new Error(`could not type into the field "${field}" (${r.error?.code ?? "refused"}); nothing was typed`);
}
