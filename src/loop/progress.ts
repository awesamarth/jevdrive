// Progress fingerprints that ignore content that changes on its own (clocks, spinners, feeds).
//
// Cua reports `effect: "unverifiable"` for ordinary AXPress clicks whether or not anything
// happened, so we judge progress from the tree. At the start of a drive we read the window twice
// without acting; lines that differ between those reads are "volatile", and their values are
// blanked in every fingerprint. A heuristic: content that only starts moving later is not caught
// (the step budget is the backstop).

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

export function fingerprint(tree: string, volatile: Set<string>): string {
  return tree
    .split("\n")
    .map((l) => (volatile.has(shape(l)) ? shape(l) : stable(l)))
    .join("\n");
}
