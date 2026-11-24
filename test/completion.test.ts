import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decideNext, HANDOFF } from "../src/decide/completion";
import * as jev from "../src/decide/jev";
import { loadRun, resumeRun, startRun, summarize } from "../src/loop/run";
import { normalizeSuccess, successMatches } from "../src/loop/success";
import { NativeSurface } from "../src/surface/native";
import type { Observation } from "../src/surface/types";

const candidate = { id: "image:Archive", label: "Archive", role: "AXImage", index: 1, kind: "open" } as const;
const project: Observation = { snapshotId: "projects", title: "Projects", text: 'AXWindow "Projects"\nAXImage "Archive"', candidates: [candidate] };
const archive: Observation = { snapshotId: "archive", title: "Archive", text: 'AXWindow "Archive"', candidates: [] };

function modelChoice(choice: string, confidence: number, completion?: jev.Decision["completion"]): jev.Decision {
  return { choice, confidence, completion, probabilities: { [choice]: 1 }, inputTokens: 20, costUsd: 0.000001, ms: 1, calls: 1 };
}

test("completion is independent of the action choice; a near-tie cannot end a run", () => {
  const maybe = { verdict: "complete", probability: 0.51 };
  expect(decideNext(modelChoice(candidate.id, 0.95, maybe), 0.35)).toBe("act");
  expect(decideNext(modelChoice(HANDOFF, 0.95, maybe), 0.35)).toBe("completion_uncertain");
  expect(decideNext(modelChoice(candidate.id, 0.95, { verdict: "complete", probability: 0.96 }), 0.35)).toBe("completion_uncertain");
  expect(decideNext(modelChoice(HANDOFF, 0.95, { verdict: "complete", probability: 0.96 }), 0.35)).toBe("model_complete");
  expect(decideNext(modelChoice(HANDOFF, 0.95, { verdict: "incomplete", probability: 0.60 }), 0.35)).toBe("completion_uncertain");
  expect(decideNext(modelChoice(HANDOFF, 0.95, { verdict: "incomplete", probability: 0.95 }), 0.35)).toBe("model_abstained");
});

test("only exact observed title or canonical URL satisfies the caller's check", () => {
  expect(successMatches({ window_title_is: "Archive" }, project)).toBe(false);
  expect(successMatches({ window_title_is: "Archive" }, archive)).toBe(true);
  expect(successMatches({ window_title_is: "Archive" }, { ...archive, title: "Archive - Files" })).toBe(false);
  const success = normalizeSuccess({ url_is: "https://EXAMPLE.test:443/doc" }, true);
  expect(successMatches(success, { ...project, text: "https://example.test/doc" })).toBe(false);
  expect(successMatches(success, { ...project, url: "https://example.test/document" })).toBe(false);
  expect(successMatches(success, { ...project, url: "https://example.test/doc?different=true" })).toBe(false);
  expect(successMatches(success, { ...project, url: "https://example.test/doc" })).toBe(true);
});

async function withFixture(run: (f: { events: string[]; setObs: (obs: Observation) => void }) => Promise<void>) {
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
  try { await run({ events, setObs: (state) => { obs = state; } }); }
  finally {
    open.mockRestore();
    reopen.mockRestore();
    if (old === undefined) delete process.env.JEVDRIVE_RUNS_DIR;
    else process.env.JEVDRIVE_RUNS_DIR = old;
    await rm(scratch, { recursive: true, force: true });
  }
}

test("verified completion uses the existing last action observation, even at the step budget", async () => {
  await withFixture(async ({ events }) => {
    const decide = spyOn(jev, "decide").mockResolvedValue(modelChoice(candidate.id, 0.95));
    try {
      const r = await startRun({ app: "Fixture", goal: "Open Archive", success: { window_title_is: "Archive" }, options: { maxSteps: 1 } });
      expect(r.status).toBe("done");
      expect(r.snapshot_id).toBe("archive");
      expect(events).toEqual(["observe:Projects", "observe:Projects", "act"]);
      expect(decide).toHaveBeenCalledTimes(1);
      await expect(resumeRun(r.run_id, { guidance: "again" })).rejects.toThrow("already met its success condition");
    } finally { decide.mockRestore(); }
  });
});

test("an already matching observation finishes without another read or Jev", async () => {
  await withFixture(async ({ events, setObs }) => {
    setObs(archive);
    const decide = spyOn(jev, "decide").mockImplementation(async () => { throw new Error("unexpected Jev call"); });
    try {
      const r = await startRun({ app: "Fixture", goal: "Open Archive", success: { window_title_is: "Archive" } });
      expect(r.status).toBe("done");
      expect(events).toEqual(["observe:Archive"]);
      expect(decide).not.toHaveBeenCalled();
    } finally { decide.mockRestore(); }
  });
});

test("even confident model completion is unverified and correctable on the exact original window", async () => {
  await withFixture(async ({ events }) => {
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
