import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareRuns, runCompare, signTestP, type BenchRun, type ScoredQuestion } from "../../scripts/bench-compare.mts";
import { saveRun } from "../../scripts/bench-corpora.mts";

type SavedCorpus = BenchRun["corpora"][number];

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lcm-bench-compare-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function question(index: number, searchHit: boolean, latencyMs = 1, empty = false): ScoredQuestion {
  const id = String(index + 1).padStart(3, "0");
  return { id, question: `question ${id}`, searchHit, empty, latencyMs };
}

function corpus(name: string, hits: boolean[], sessions = 40): SavedCorpus {
  return { corpus: name, sessions, outcomes: hits.map((hit, index) => question(index, hit)) };
}

const repeat = (count: number, hit: boolean): boolean[] => Array.from({ length: count }, () => hit);

function save(name: string, run: BenchRun): string {
  const file = join(root, name);
  writeFileSync(file, JSON.stringify(run));
  return file;
}

describe("signTestP", () => {
  it("is two-sided and exact", () => {
    expect(signTestP(0, 5)).toBe(2 / 32);
    expect(signTestP(5, 0)).toBe(signTestP(0, 5));
    expect(signTestP(8, 8)).toBe(1);
  });

  it("stays finite where 2^n overflows a double", () => {
    const pValue = signTestP(600, 500);
    expect(pValue).toBeGreaterThan(0.001);
    expect(pValue).toBeLessThan(0.005);
  });
});

describe("compareRuns", () => {
  it("pairs questions by id and gives the exact sign-test p for 13 gained and 3 lost", () => {
    const before = [...repeat(13, false), ...repeat(3, true), ...repeat(4, true)];
    const after = [...repeat(13, true), ...repeat(3, false), ...repeat(4, true)];

    const comparison = compareRuns({ corpora: [corpus("/repo/a", before)] }, { corpora: [corpus("/repo/a", after)] });

    expect(comparison.pooled).toMatchObject({ questions: 20, gained: 13, lost: 3, ties: 4, direction: "better" });
    // 2 * (C(16,0) + C(16,1) + C(16,2) + C(16,3)) / 2^16
    expect(comparison.pooled.signTestP).toBe(1394 / 65536);
    expect(comparison.corpora[0].lostIds).toEqual(["014", "015", "016"]);
    expect(comparison.corpora[0].gainedIds).toHaveLength(13);
  });

  it("reports nothing moved for two runs of the same snapshot", () => {
    const run: BenchRun = { corpora: [corpus("/repo/a", [true, false, true]), corpus("/repo/b", [false, true])] };

    const comparison = compareRuns(run, structuredClone(run));

    expect(comparison.pooled).toEqual({
      questions: 5, gained: 0, lost: 0, ties: 5, signTestP: 1, emptyRateDelta: 0, p95DeltaMs: 0, direction: "even",
    });
    expect(comparison.regressed).toEqual([]);
  });

  it("flags a corpus that got worse even when the pooled score improves", () => {
    const before: BenchRun = { corpora: [corpus("/repo/a", repeat(6, false)), corpus("/repo/b", repeat(6, true))] };
    const after: BenchRun = { corpora: [corpus("/repo/a", repeat(6, true)), corpus("/repo/b", [...repeat(4, true), false, false])] };

    const comparison = compareRuns(before, after);

    expect(comparison.pooled).toMatchObject({ gained: 6, lost: 2, direction: "better" });
    expect(comparison.corpora.map((entry) => entry.direction)).toEqual(["better", "worse"]);
    expect(comparison.regressed).toEqual(["/repo/b"]);
    expect(comparison.corpora[1].lostIds).toEqual(["005", "006"]);
  });

  it("reports the empty-rate and p95 changes", () => {
    const before = { corpus: "/repo/a", sessions: 40, outcomes: [...Array(20).keys()].map((index) => question(index, true, index + 1)) };
    const after = {
      corpus: "/repo/a",
      sessions: 40,
      outcomes: [...Array(20).keys()].map((index) => question(index, index >= 2, index + 6, index < 2)),
    };

    const comparison = compareRuns({ corpora: [before] }, { corpora: [after] });

    expect(comparison.pooled.emptyRateDelta).toBe(0.1);
    expect(comparison.pooled.p95DeltaMs).toBe(5);
  });
});

describe("runCompare", () => {
  const baseline: SavedCorpus = corpus("/repo/a", [true, false, true]);
  const runOf = (...corpora: SavedCorpus[]): BenchRun => ({ corpora });
  const extra = corpus("/repo/b", [true]);

  // Each case leaves one side unmatched, so its refusal is the only one that fires.
  it.each([
    ["a question is only in the first run", runOf(baseline), runOf({ ...baseline, outcomes: [question(0, true), question(1, false)] }), "question 003 scored only in the first run"],
    ["a question is only in the second run", runOf(baseline), runOf({ ...baseline, outcomes: [...baseline.outcomes, question(3, true)] }), "question 004 scored only in the second run"],
    ["an id asks another question", runOf(baseline), runOf({ ...baseline, outcomes: [question(0, true), question(1, false), { ...question(2, true), question: "rebuilt" }] }), "question 003 asks something different"],
    ["an id is listed twice", runOf(baseline), runOf({ ...baseline, outcomes: [question(0, true), question(1, false), question(1, true)] }), "question 002 listed twice in the second run"],
    ["the corpus grew between runs", runOf(baseline), runOf({ ...baseline, sessions: 41 }), "40 sessions in the first run, 41 in the second"],
    ["the session count is unknown", runOf(baseline), runOf({ ...baseline, sessions: -1 }), "session count unknown"],
    ["a corpus is only in the first run", runOf(baseline, extra), runOf(baseline), "/repo/b: scored only in the first run"],
    ["a corpus is only in the second run", runOf(baseline), runOf(baseline, extra), "/repo/b: scored only in the second run"],
    ["a corpus has no questions", runOf(corpus("/repo/a", [])), runOf(corpus("/repo/a", [])), "/repo/a: no questions scored"],
    ["neither run has a corpus", runOf(), runOf(), "neither run scored a corpus"],
  ])("exits 1 without comparing when %s", (_case, first, second, reason) => {
    const result = runCompare([save("before.json", first), save("after.json", second)]);

    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("not paired");
    expect(result.output).toContain(reason);
  });

  it("exits 1 for a file that is not a saved run", () => {
    const result = runCompare([save("before.json", { corpora: [baseline] }), save("report.json", { total: 3, searchHitRate: 1 } as unknown as BenchRun)]);

    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("is not a run saved by");
  });

  it("reads runs saved by bench-corpora and prints JSON", () => {
    const file = join(root, "run.json");
    saveRun(file, { corpora: [baseline] });

    const result = runCompare([file, file, "--json"]);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output).pooled).toMatchObject({ questions: 3, gained: 0, lost: 0 });
    expect(() => saveRun(file, { corpora: [] })).toThrow(/EEXIST/);
  });
});
