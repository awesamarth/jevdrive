// A surface is what the loop drives: one native window, or one browser tab.
import type { Candidate } from "../candidates/tree";

export interface Observation {
  snapshotId: string;
  /** What Jev reads as the current window/page. */
  text: string;
  title: string;
  url?: string;
  candidates: Candidate[];
  /** Text fields the caller could fill on resume (visible name, or "(unnamed)"). */
  fields?: string[];
}

/** A screenshot Jev can look at, and the frame its click coordinates live in. */
export interface VisionShot {
  png: Uint8Array;
  width: number; // screenshot pixels: the space Cua's x/y click uses
  height: number;
  captureId: string; // binds the click to exactly this screenshot
}

export interface ActOutcome {
  ok: boolean;
  /** A transient refusal (e.g. the window's AX surface was briefly unresolved): look again and retry. */
  retryable?: boolean;
  message?: string;
  obs?: Observation;
  /** The surface saw the view move (a list scrolled) even if the text it reads stayed the same. */
  moved?: boolean;
  /** The click opened a page in a new tab and the surface now works there (its title or URL). */
  newTab?: string;
}

export type BrowserMode = "isolated" | "mine";

/** Persisted in run.json; enough to find or reopen the surface from another process. */
export type SurfaceRef =
  | { kind: "native"; app: string; pid: number; window_id: number; title: string }
  | { kind: "browser"; browser: string; mode: BrowserMode; pid: number; window_id: number; title: string; url?: string; exact_new_tab?: true };

export interface Surface {
  readonly kind: SurfaceRef["kind"];
  readonly appName: string;
  readonly pid: number;
  /** Optional goal-derived action hints, without observing or acting. */
  setGoal?(goal: string): void;
  observe(): Promise<Observation>;
  /**
   * Browser: keep reading while Jev decides on `seen`; report whether the page's actions stayed the
   * same, only grew (new elements), or changed (URL, or elements Jev saw gone/shifted).
   */
  watch?(seen: Observation, until: Promise<unknown>): Promise<"same" | "grew" | "changed">;
  /** After watch() said "changed": whether Jev's choice to act still stands on the newer read. */
  keepsChoice?(seen: Observation, chosen: Candidate): boolean;
  act(c: Candidate): Promise<ActOutcome>;
  /** Native: the app's menus, offered when nothing in the window fits the goal. */
  menuOptions?(): Candidate[];
  /** Native: how many menus were read since the last action in the window. */
  menusRead?(): number;
  /** Type caller-supplied text into `field` (a candidate id or a field's visible name), or the focused field. */
  type(text: string, opts: { field?: string; submit?: boolean }): Promise<string>;
  screenshot(path: string): Promise<string | undefined>;
  /** Vision fallback (native windows): a screenshot to decide from, and a pixel click on it. */
  visionShot?(): Promise<VisionShot>;
  clickAt?(x: number, y: number, captureId: string): Promise<ActOutcome>;
  /** The view once it changes again, within budgetMs, or undefined if it holds still (what an action
   * sets off after its first effect: a confirmation toast after a dialog closes). */
  awaitChange?(budgetMs: number): Promise<Observation | undefined>;
  alive(): Promise<boolean>;
  ref(): SurfaceRef;
  /** Where an option's element is on screen (points, top-left origin), when the latest read knows. */
  frameOf?(c: Candidate): Frame | undefined;
}

export interface Frame { x: number; y: number; w: number; h: number }

/**
 * How long a page may keep loading (changing by itself) before we act on it anyway: bounds both a
 * wait Jev chooses and re-deciding while the page changes. A ceiling, not a delay: both end as soon
 * as the page is seen holding still (a wait ends on the first change).
 */
export const PAGE_LOAD_BUDGET_MS = 6_000;

export const SCROLL_OPTIONS: Candidate[] = [
  {
    id: "scroll_down",
    label: "scroll down",
    role: "scroll",
    kind: "scroll_down",
    index: -1,
    description: "Scroll the page down to see more of it. Use this to look for the needed element further down when it is not among the listed options.",
  },
  {
    id: "scroll_up",
    label: "scroll up",
    role: "scroll",
    kind: "scroll_up",
    index: -1,
    description: "Scroll back up. The end of the page has been reached; use this to go back to something higher up.",
  },
];
