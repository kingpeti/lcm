/**
 * Compare two saved `bench-corpora.mts run` records question by question.
 *
 * Two pooled hit rates can agree while the questions behind them moved in
 * opposite directions, and a difference of a few hits over a few hundred
 * questions is often noise. Pairing each question with itself counts what a
 * change gained and lost, and the exact sign test says how often a change
 * that did nothing would split the moved questions at least that unevenly.
 *
 *   npx tsx scripts/bench-corpora.mts run before.json
 *   npx tsx scripts/bench-corpora.mts run after.json
 *   npx tsx scripts/bench-compare.mts before.json after.json [--json]
 *
 * Exits 1 without comparing when the runs are not paired: a corpus scored in
 * only one of them, a session count that differs, or a question missing,
 * listed twice or asking something else on one side.
 */
import { readFileSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { p95LatencyMs, type QueryOutcome } from "../src/bench.js";

/** The fields a comparison reads; a saved run carries whole outcomes. */
export type ScoredQuestion = Pick<QueryOutcome, "id" | "question" | "searchHit" | "empty" | "latencyMs">;
export type BenchRun = { corpora: Array<{ corpus: string; sessions: number; outcomes: ScoredQuestion[] }> };

export type Tally = {
  questions: number;
  gained: number;
  lost: number;
  ties: number;
  signTestP: number;
  emptyRateDelta: number;
  p95DeltaMs: number;
  direction: "better" | "worse" | "even";
};
export type CorpusComparison = Tally & { corpus: string; gainedIds: string[]; lostIds: string[] };
export type Comparison = { corpora: CorpusComparison[]; pooled: Tally; regressed: string[] };

type Pair = { before: ScoredQuestion; after: ScoredQuestion };

const USAGE = "Usage: npx tsx scripts/bench-compare.mts <before.json> <after.json> [--json]\n";

const gainedHit = (pair: Pair): boolean => !pair.before.searchHit && pair.after.searchHit;
const lostHit = (pair: Pair): boolean => pair.before.searchHit && !pair.after.searchHit;

/**
 * Exact two-sided sign test over the questions that changed. Ties carry no
 * direction, so they are left out. BigInt keeps the binomial tail exact at
 * pooled sizes where 2^n no longer fits a double.
 */
export function signTestP(gained: number, lost: number): number {
  const changed = BigInt(gained + lost);
  const smaller = BigInt(Math.min(gained, lost));
  let coefficient = 1n;
  let tail = 0n;
  for (let i = 0n; i <= smaller; i++) {
    tail += coefficient;
    coefficient = (coefficient * (changed - i)) / (i + 1n);
  }
  const scale = 10n ** 18n;
  return Math.min(1, Number((2n * tail * scale) / 2n ** changed) / 1e18);
}

function tally(pairs: readonly Pair[]): Tally {
  const gained = pairs.filter(gainedHit).length;
  const lost = pairs.filter(lostHit).length;
  const emptyChange = pairs.filter((pair) => pair.after.empty).length - pairs.filter((pair) => pair.before.empty).length;
  const p95Change = p95LatencyMs(pairs.map((pair) => pair.after)) - p95LatencyMs(pairs.map((pair) => pair.before));
  return {
    questions: pairs.length,
    gained,
    lost,
    ties: pairs.length - gained - lost,
    signTestP: signTestP(gained, lost),
    emptyRateDelta: emptyChange / pairs.length,
    p95DeltaMs: Math.round(p95Change * 10) / 10,
    direction: gained > lost ? "better" : gained < lost ? "worse" : "even",
  };
}

/** Records a problem for a key seen twice instead of letting the later entry win. */
function indexOnce<Item>(items: readonly Item[], key: (item: Item) => string, problems: string[], duplicate: (name: string) => string): Map<string, Item> {
  const indexed = new Map<string, Item>();
  for (const item of items) {
    const name = key(item);
    if (indexed.has(name)) problems.push(duplicate(name));
    else indexed.set(name, item);
  }
  return indexed;
}

/** Throws, listing every reason at once, unless each corpus and question pairs exactly. */
export function compareRuns(before: BenchRun, after: BenchRun): Comparison {
  const problems: string[] = [];
  const firstCorpora = indexOnce(before.corpora, (entry) => entry.corpus, problems, (corpus) => `${corpus}: listed twice in the first run`);
  const secondCorpora = indexOnce(after.corpora, (entry) => entry.corpus, problems, (corpus) => `${corpus}: listed twice in the second run`);
  for (const corpus of secondCorpora.keys()) {
    if (!firstCorpora.has(corpus)) problems.push(`${corpus}: scored only in the second run`);
  }

  const corpora: CorpusComparison[] = [];
  const allPairs: Pair[] = [];
  for (const [corpus, first] of firstCorpora) {
    const second = secondCorpora.get(corpus);
    if (!second) {
      problems.push(`${corpus}: scored only in the first run`);
      continue;
    }
    if (first.sessions < 0 || second.sessions < 0) problems.push(`${corpus}: session count unknown`);
    else if (first.sessions !== second.sessions) problems.push(`${corpus}: ${first.sessions} sessions in the first run, ${second.sessions} in the second`);
    if (first.outcomes.length === 0) problems.push(`${corpus}: no questions scored`);

    const firstQuestions = indexOnce(first.outcomes, (outcome) => outcome.id, problems, (id) => `${corpus}: question ${id} listed twice in the first run`);
    const secondQuestions = indexOnce(second.outcomes, (outcome) => outcome.id, problems, (id) => `${corpus}: question ${id} listed twice in the second run`);
    const pairs: Pair[] = [];
    for (const [id, outcome] of firstQuestions) {
      const match = secondQuestions.get(id);
      if (!match) problems.push(`${corpus}: question ${id} scored only in the first run`);
      // Generated ids restart at 001 on every build, so a rebuilt set reuses them for new questions.
      else if (match.question !== outcome.question) problems.push(`${corpus}: question ${id} asks something different in each run`);
      else pairs.push({ before: outcome, after: match });
    }
    for (const id of secondQuestions.keys()) {
      if (!firstQuestions.has(id)) problems.push(`${corpus}: question ${id} scored only in the second run`);
    }

    allPairs.push(...pairs);
    corpora.push({
      corpus,
      ...tally(pairs),
      gainedIds: pairs.filter(gainedHit).map((pair) => pair.before.id),
      lostIds: pairs.filter(lostHit).map((pair) => pair.before.id),
    });
  }
  if (firstCorpora.size === 0 && secondCorpora.size === 0) problems.push("neither run scored a corpus");
  if (problems.length > 0) throw new Error(`The runs are not paired, so nothing was compared:\n  ${problems.join("\n  ")}`);

  return {
    corpora,
    pooled: tally(allPairs),
    regressed: corpora.filter((entry) => entry.direction === "worse").map((entry) => entry.corpus),
  };
}

function isScoredQuestion(value: unknown): value is ScoredQuestion {
  if (typeof value !== "object" || value === null) return false;
  const fields = value as Record<string, unknown>;
  return typeof fields.id === "string" && typeof fields.question === "string" && typeof fields.searchHit === "boolean"
    && typeof fields.empty === "boolean" && typeof fields.latencyMs === "number";
}

function isRun(value: unknown): value is BenchRun {
  if (typeof value !== "object" || value === null) return false;
  const corpora = (value as Record<string, unknown>).corpora;
  return Array.isArray(corpora) && corpora.every((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return false;
    const fields = entry as Record<string, unknown>;
    return typeof fields.corpus === "string" && typeof fields.sessions === "number"
      && Array.isArray(fields.outcomes) && fields.outcomes.every(isScoredQuestion);
  });
}

export function readRun(file: string): BenchRun {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRun(parsed)) throw new Error(`${file} is not a run saved by \`scripts/bench-corpora.mts run <file>\`.`);
  return parsed;
}

function signed(value: number, digits: number): string {
  return `${value > 0 ? "+" : ""}${value.toFixed(digits)}`;
}

function row(label: string, entry: Tally): string {
  return `${(basename(label) || label).slice(0, 22).padEnd(22)} n=${String(entry.questions).padStart(4)}` +
    `  gained=${String(entry.gained).padStart(3)}  lost=${String(entry.lost).padStart(3)}  ties=${String(entry.ties).padStart(4)}` +
    `  p=${entry.signTestP.toPrecision(3)}  empty=${signed(entry.emptyRateDelta, 3)}  p95=${signed(entry.p95DeltaMs, 1)}ms  ${entry.direction}`;
}

function renderComparison(comparison: Comparison): string {
  const lines: string[] = [];
  for (const entry of comparison.corpora) {
    lines.push(row(entry.corpus, entry));
    if (entry.gainedIds.length > 0) lines.push(`  gained ${entry.gainedIds.join(" ")}`);
    if (entry.lostIds.length > 0) lines.push(`  lost   ${entry.lostIds.join(" ")}`);
  }
  const { pooled, regressed } = comparison;
  lines.push(
    "",
    row("pooled", pooled),
    `${pooled.gained} gained and ${pooled.lost} lost of ${pooled.questions} questions: exact two-sided sign test p = ${pooled.signTestP.toPrecision(3)}`,
    regressed.length > 0
      ? `worse on ${regressed.length}/${comparison.corpora.length} corpora: ${regressed.join(", ")}`
      : `no corpus got worse (${comparison.corpora.length} compared)`,
    "",
  );
  return lines.join("\n");
}

/** Exit code 0 with the comparison, or 1 with the reason nothing was compared. */
export function runCompare(args: readonly string[]): { exitCode: number; output: string } {
  const json = args.includes("--json");
  const [beforeFile, afterFile, ...extra] = args.filter((arg) => arg !== "--json");
  if (!beforeFile || !afterFile || extra.length > 0) return { exitCode: 1, output: USAGE };
  try {
    const comparison = compareRuns(readRun(beforeFile), readRun(afterFile));
    return { exitCode: 0, output: json ? `${JSON.stringify(comparison, null, 2)}\n` : renderComparison(comparison) };
  } catch (error) {
    return { exitCode: 1, output: `${error instanceof Error ? error.message : String(error)}\n` };
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const result = runCompare(process.argv.slice(2));
  (result.exitCode === 0 ? process.stdout : process.stderr).write(result.output);
  process.exitCode = result.exitCode;
}
