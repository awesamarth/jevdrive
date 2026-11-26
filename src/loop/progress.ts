// Progress fingerprints that ignore content that changes on its own (clocks, spinners, feeds).
//
// Cua reports `effect: "unverifiable"` for ordinary AXPress clicks whether or not anything
// happened, so we judge progress from the tree. Native windows take two startup reads without
// acting: lines that differ are "volatile", and their values are blanked in fingerprints. Browser
// tabs start from one usable snapshot and don't mask volatility. The step budget is the backstop.

/** Line with its row index removed (indices shift between snapshots). */
const stable = (line: string) => line.replace(/\[\d+\] /, "");
/** Line with row index and every quoted value removed: identifies "the same kind of row". */
const shape = (line: string) => stable(line).replace(/"[^"]*"/g, '""');

export function volatileShapes(first: string, second: string): Set<string> {
  const before = new Set(first.split("\n").map(stable));
  const out = new Set<string>();
  for (const line of second.split("\n")) {
    if (line.trim() && !before.has(stable(line))) out.add(shape(line));
  }
  return out;
}

/**
 * `unordered`: compare the multiset of lines, not their order. Cua's browser snapshots (0.62.1) list
 * equally ranked nodes in a different order on each read of an unchanged page; measured on
 * Wikipedia in Brave, 354 identical lines reshuffled on every read, so five presses on a focused
 * search box each looked like progress and the run burned its step budget instead of handing off.
 */
export function fingerprint(tree: string, volatile: Set<string>, unordered = false): string {
  const lines = tree.split("\n").map((l) => (volatile.has(shape(l)) ? shape(l) : stable(l)));
  return (unordered ? lines.sort() : lines).join("\n");
}
