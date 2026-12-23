import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decideNext, HANDOFF } from "../src/decide/completion";
import * as jev from "../src/decide/jev";
import { loadRun, resumeRun, startRun, summarize } from "../src/loop/run";
import { NativeSurface } from "../src/surface/native";
import type { Observation, Surface } from "../src/surface/types";

const candidate = { id: "image:Archive", label: "Archive", role: "AXImage", index: 1, kind: "open" } as const;
const project: Observation = { snapshotId: "projects", title: "Projects", text: 'AXWindow "Projects"\nAXImage "Archive"', candidates: [candidate] };
const archive: Observation = { snapshotId: "archive", title: "Archive", text: 'AXWindow "Archive"', candidates: [] };

function modelChoice(choice: string, confidence: number, completion?: jev.Decision["completion"]): jev.Decision {
  return { choice, confidence, completion, probabilities: { [choice]: 1 }, inputTokens: 20, costUsd: 0.000001, ms: 1, calls: 1 };
}

test("completion is independent of the action choice; a near-tie cannot end a run", () => {
  const maybe = { verdict: "complete", probability: 0.45 };
  expect(decideNext(modelChoice(candidate.id, 0.95, maybe), 0.35)).toBe("act");
  expect(decideNext(modelChoice(HANDOFF, 0.95, maybe), 0.35)).toBe("completion_uncertain");
  // Nothing left to press and a majority "complete": stop, unverified.
  expect(decideNext(modelChoice(HANDOFF, 0.95, { verdict: "complete", probability: 0.68 }), 0.35)).toBe("model_complete");
  expect(decideNext(modelChoice(candidate.id, 0.95, { verdict: "complete", probability: 0.68 }), 0.35)).toBe("act");
  expect(decideNext(modelChoice(candidate.id, 0.95, { verdict: "complete", probability: 0.96 }), 0.35)).toBe("completion_uncertain");
  expect(decideNext(modelChoice(HANDOFF, 0.95, { verdict: "complete", probability: 0.96 }), 0.35)).toBe("model_complete");
  expect(decideNext(modelChoice(HANDOFF, 0.95, { verdict: "incomplete", probability: 0.60 }), 0.35)).toBe("completion_uncertain");
  expect(decideNext(modelChoice(HANDOFF, 0.95, { verdict: "incomplete", probability: 0.95 }), 0.35)).toBe("model_abstained");
});

async function withFixture(run: (events: string[]) => Promise<void>) {
  const scratch = await mkdtemp(join(tmpdir(), "jevdrive-completion-test-"));
  const old = process.env.JEVDRIVE_RUNS_DIR;
  process.env.JEVDRIVE_RUNS_DIR = scratch;
  const events: string[] = [];
  let obs = project;
  const ref = () => ({ kind: "native", app: "Fixture", pid: process.pid, window_id: 65, title: obs.title }) as const;
  const surface = {
    kind: "native", pid: process.pid, appName: "Fixture", ref,
    observe: async () => { events.push(`observe:${obs.title}`); return obs; },
    act: async () => { events.push("act"); obs = archive; return { ok: true, obs }; },
    alive: async () => false,
    screenshot: async () => { events.push("screenshot"); return "fake.png"; },
  } as unknown as NativeSurface;
  const open = spyOn(NativeSurface, "open").mockResolvedValue(surface);
  const reopen = spyOn(NativeSurface, "reopen").mockImplementation(async (target, _hint, requireOriginal) => {
    expect(requireOriginal).toBe(true);
    expect(target.window_id).toBe(ref().window_id);
    events.push("reattach");
    if (events.filter(e => e === "reattach").length > 1) throw new Error("original window is gone");
    return surface;
  });
  try { await run(events); }
  finally {
    open.mockRestore();
    reopen.mockRestore();
    if (old === undefined) delete process.env.JEVDRIVE_RUNS_DIR;
    else process.env.JEVDRIVE_RUNS_DIR = old;
    await rm(scratch, { recursive: true, force: true });
  }
}

test("verified completion uses the existing last action observation, even at the step budget", async () => {
  await withFixture(async (events) => {
    const decide = spyOn(jev, "decide").mockResolvedValue(modelChoice(candidate.id, 0.95));
    try {
      const r = await startRun({ app: "Fixture", goal: "Open Archive", success: { window_title_is: "Archive" }, options: { maxSteps: 1 } });
      expect(r.status).toBe("done");
      expect(r.snapshot_id).toBe("archive");
      expect(events).toEqual(["observe:Projects", "act"]); // one step: nothing later to compare a second read with
      expect(decide).toHaveBeenCalledTimes(1);
      await expect(resumeRun(r.run_id, { guidance: "again" })).rejects.toThrow("already met its success condition");
    } finally { decide.mockRestore(); }
  });
});

test("completion is correctable on the original surface without replaying a dismissed selection", async () => {
  await withFixture(async () => {
    const url = "https://example.test/document";
    const open = { id: "button:Labels", label: "Labels", role: "button", kind: "click", index: 0 } as const;
    const item = { id: "menuitem:Review", label: "Review", role: "menuitem", kind: "click", index: 1 } as const;
    const page: Observation = { snapshotId: "a", title: "Document", url, text: "Document", candidates: [open] };
    const menu = { ...page, snapshotId: "b", text: "Document labels", candidates: [open, item] };
    let current = page;
    const clicks: string[] = [];
    const surface: Surface = {
      kind: "browser", pid: process.pid, appName: "Fixture",
      ref: () => ({ kind: "browser", browser: "com.google.Chrome", mode: "mine", pid: process.pid, window_id: 1, title: page.title, url }),
      alive: async () => true, observe: async () => current,
      act: async c => {
        clicks.push(c.id);
        current = c.id === open.id ? menu : { ...page, text: "Document 12:01" };
        return { ok: true, obs: current };
      },
      awaitChange: async () => current = { ...page, text: 'Document 12:02\n- text "Label applied"' },
      type: async () => { throw Error("unexpected input"); },
      screenshot: async () => { throw Error("unexpected screenshot"); },
    };
    const decide = spyOn(jev, "decide").mockResolvedValueOnce(modelChoice(open.id, 1))
      .mockResolvedValueOnce(modelChoice(item.id, 1)).mockResolvedValueOnce(modelChoice(open.id, 0.57))
      .mockResolvedValueOnce(modelChoice(HANDOFF, 1, { verdict: "complete", probability: 0.98 }))
      .mockResolvedValue(modelChoice(item.id, 1));
    try {
      const r = await startRun({ url, goal: "Apply Review" }, { surface });
      // The decision before the delayed confirmation already has the selection's effect.
      expect(decide.mock.calls[2]?.[0].history.at(-1)).toContain('pressed "Review" (the menu closed after this selection)');
      expect(r.final_view?.[1]).toBe("Label applied");
      expect(r.status).toBe("unverified");
      current = menu; // stale selection is visible again at resume
      const resumed = await resumeRun(r.run_id, { guidance: "Check Review" });
      expect(resumed.reason).toBe("completion_uncertain");
      expect(clicks).toEqual([open.id, item.id]);
    } finally { decide.mockRestore(); }
  });
  await withFixture(async (events) => {
    const complete = modelChoice(HANDOFF, 0.95, { verdict: "complete", probability: 0.96 });
    const decide = spyOn(jev, "decide").mockResolvedValueOnce(complete)
      .mockResolvedValueOnce(modelChoice(candidate.id, 0.95, { verdict: "complete", probability: 0.51 }))
      .mockResolvedValue(complete);
    try {
      const r = await startRun({ app: "Fixture", window: "Fixture start", goal: "Open Archive" });
      expect(summarize(r).status).toBe("unverified");
      expect(r.final_view?.[0]).toBe("Projects");
      await expect(resumeRun(r.run_id)).rejects.toThrow("supply guidance");
      const resumed = await resumeRun(r.run_id, { guidance: "Open Archive itself, not just its parent." });
      expect(resumed.status).toBe("unverified");
      expect(resumed.final_view?.[0]).toBe("Archive");
      expect(events).toEqual(["observe:Projects", "observe:Projects", "reattach", "observe:Projects", "observe:Projects", "act"]);
      const gone = await resumeRun(r.run_id, { guidance: "Take another look." });
      expect(gone.status).toBe("error");
      expect((await loadRun(r.run_id)).require_original).toBe(true);
      expect((await resumeRun(r.run_id)).error).toBe("original window is gone");
    } finally { decide.mockRestore(); }
  });
});
