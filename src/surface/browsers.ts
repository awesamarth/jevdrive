// Which browsers the page-aware route can drive. Cua's typed browser tools speak CDP, so any
// Chromium-family browser works; Cua documents Chrome, Edge and Brave. Safari and Firefox are not
// Chromium: they go through the native accessibility route instead.
import * as cua from "../driver/cua";

export interface BrowserApp {
  bundleId: string;
  name: string;
}

export const CHROMIUM_BROWSERS: BrowserApp[] = [
  { bundleId: "com.google.Chrome", name: "Google Chrome" },
  { bundleId: "com.brave.Browser", name: "Brave Browser" },
  { bundleId: "com.microsoft.edgemac", name: "Microsoft Edge" },
  { bundleId: "org.chromium.Chromium", name: "Chromium" },
  { bundleId: "com.vivaldi.Vivaldi", name: "Vivaldi" },
  { bundleId: "com.operasoftware.Opera", name: "Opera" },
];

const ALIASES: Record<string, string> = {
  chrome: "com.google.Chrome",
  "google chrome": "com.google.Chrome",
  brave: "com.brave.Browser",
  "brave browser": "com.brave.Browser",
  edge: "com.microsoft.edgemac",
  "microsoft edge": "com.microsoft.edgemac",
  chromium: "org.chromium.Chromium",
  vivaldi: "com.vivaldi.Vivaldi",
  opera: "com.operasoftware.Opera",
};

/** The Chromium browser this app name / bundle id refers to, or undefined if it isn't one. */
export function resolveBrowser(app?: string): BrowserApp | undefined {
  if (!app) return undefined;
  const key = app.trim().toLowerCase();
  const id = ALIASES[key] ?? CHROMIUM_BROWSERS.find((b) => b.bundleId.toLowerCase() === key)?.bundleId;
  return CHROMIUM_BROWSERS.find((b) => b.bundleId === id);
}

/** With no browser named: the running Chromium browser whose window is frontmost. */
export async function frontmostRunningBrowser(): Promise<BrowserApp | undefined> {
  const { windows } = await cua.call<{ windows: any[] }>("list_windows", {});
  const names = new Map(CHROMIUM_BROWSERS.map((b) => [b.name, b] as const));
  const hits = windows
    .filter((w) => w.layer === 0 && names.has(w.app_name))
    .sort((a, b) => (b.z_index ?? -1) - (a.z_index ?? -1));
  return hits[0] ? names.get(hits[0].app_name) : undefined;
}
