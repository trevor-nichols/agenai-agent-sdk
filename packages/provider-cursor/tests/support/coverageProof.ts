// ------------------------------------------------------------------------------------------------
//                coverageProof.ts - The default and exhaustive lanes run exactly the baseline cells (ExecPlan D15)
// ------------------------------------------------------------------------------------------------

// Usage, from the package directory, with case logs written by AGEN_AI_CASE_LOG (caseLog.ts):
//   node --import tsx tests/support/coverageProof.ts <baseline.jsonl> <default.jsonl> <exhaustive.jsonl>
// The baseline is the old files run at an instrumentation-only commit; the default and exhaustive
// logs are `tests/*.test.ts` and `tests/exhaustive/*.test.ts` run on the candidate. A cell's identity
// is its whole log line: ordinal, labels, sample and, for a scenario, its ordered probes with their
// expected outcomes. After the proof, each self-check degrades a copy of the candidate's logs and
// must make the proof fail.

import { readFileSync } from 'node:fs';
import { type Item6Sample, item6Scalar } from './item6Oracle.js';

type Cell = Record<string, unknown> & { test: string; skipped?: true };
type Lanes = { baseline: readonly Cell[]; default: readonly Cell[]; exhaustive: readonly Cell[] };

const project = 'generated item 6 and D56 at project';
const sweep = 'every port of each special scheme has a structure-keeping twin, mid-value and at the value\'s start';
const representative = 'representative ports of each special scheme have a structure-keeping twin, mid-value and at the value\'s start';
// The default project subset: the first scenario of each label and claim class, and every sixteenth.
const stride = 16;
// The ports the default port test runs, fixed here apart from the generator that chooses them.
const defaultPorts = [1, 9, 10, 79, 80, 81, 99, 100, 283, 442, 443, 444, 921, 999, 1_000, 1_087, 1_845, 2_933, 3_587, 5_679,
  7_705, 7_820, 8_196, 8_250, 9_918, 9_999, 10_000, 10_013, 11_219, 11_460, 11_661, 11_956, 12_465, 12_762, 15_350, 16_595,
  16_684, 19_293, 19_510, 20_656, 22_948, 24_127, 24_583, 25_719, 27_009, 28_501, 30_823, 30_948, 31_481, 32_353, 36_329,
  36_900, 37_386, 37_877, 38_842, 39_333, 40_182, 40_881, 41_331, 41_341, 42_430, 43_114, 43_899, 45_360, 48_106, 48_503,
  48_968, 50_492, 54_930, 55_878, 57_373, 57_507, 58_693, 59_374, 62_916, 63_139, 63_487, 65_146, 65_351, 65_535];

const root = (cell: Cell) => cell.test.split(' > ')[0]!;
const without = (cell: Cell, ...fields: string[]) => JSON.stringify(Object.fromEntries(Object.entries(cell).filter(([name]) => !fields.includes(name))));
const portIdentity = (cell: Cell) => without(cell, 'test');
function byTest(cells: readonly Cell[]) {
  const found = new Map<string, Cell[]>();
  for (const cell of cells) {
    const group = found.get(root(cell));
    if (group) group.push(cell);
    else found.set(root(cell), [cell]);
  }
  return found;
}
const short = (text: string) => text.length > 240 ? text.slice(0, 240) + '…' : text;

function sameCells(failures: string[], lost: string[], what: string, want: readonly string[], got: readonly string[]) {
  const counts = new Map<string, number>();
  for (const identity of want) counts.set(identity, (counts.get(identity) ?? 0) + 1);
  for (const identity of got) counts.set(identity, (counts.get(identity) ?? 0) - 1);
  const missing = [...counts].filter(([, count]) => count > 0);
  const extra = [...counts].filter(([, count]) => count < 0);
  for (const [identity] of missing) lost.push(identity);
  if (missing.length) failures.push(`${what}: ${missing.length} cells missing, for example ${short(missing[0]![0])}`);
  if (extra.length) failures.push(`${what}: ${extra.length} cells not in the expected set, for example ${short(extra[0]![0])}`);
}

export function prove({ baseline, default: candidate, exhaustive }: Lanes) {
  const failures: string[] = [];
  const missing: string[] = [];
  const same = (what: string, want: readonly string[], got: readonly string[]) => sameCells(failures, missing, what, want, got);
  const old = byTest(baseline);
  const lane = byTest(candidate);
  const full = byTest(exhaustive);
  const identities = (cells: readonly Cell[] | undefined) => (cells ?? []).map((cell) => JSON.stringify(cell));

  // The exhaustive lane runs exactly the reduced tests' full baseline sets.
  same('exhaustive test names', [project, sweep], [...full.keys()]);
  same(`exhaustive ${project}`, identities(old.get(project)), identities(full.get(project)));
  same('exhaustive port sweep', identities(old.get(sweep)), identities(full.get(sweep)));

  // The default lane runs every other baseline test exactly, skips included.
  same('default test names', [...old.keys()].map((name) => name === sweep ? representative : name), [...lane.keys()]);
  for (const [name, cells] of old) {
    if (name !== project && name !== sweep) same(`default ${name}`, identities(cells), identities(lane.get(name)));
  }

  // The default project subset follows its rule over the baseline's scenarios in ordinal order.
  const represented = new Set<string>();
  const expected = [...old.get(project) ?? []].sort((left, right) => Number(left.n) - Number(right.n)).filter((cell) => {
    const pair = `${String(cell.label)} ${cell.planted ? 'planted' : 'ordinary'}`;
    const selected = !represented.has(pair) || Number(cell.n) % stride === 0;
    represented.add(pair);
    return selected;
  });
  same(`default ${project}`, identities(expected), identities(lane.get(project)));

  // The default port test runs exactly the fixed ports, each a baseline cell.
  const ports = ['http', 'https'].flatMap((scheme) => defaultPorts.flatMap((port) => ['mid', 'leading']
    .map((position) => JSON.stringify({ scheme, port, position }))));
  const swept = new Set((old.get(sweep) ?? []).map(portIdentity));
  for (const identity of ports) if (!swept.has(identity)) failures.push(`default port ${identity} is not a baseline cell`);
  same('default port test', ports, (lane.get(representative) ?? []).map(portIdentity));
  return { failures, missing, expected: expected.length, ports: ports.length };
}

// Degraded copies of the candidate's logs. The proof must reject each and report the cell it lost.
type Probes = readonly (readonly [string, string])[];
const probesOf = (cell: Cell) => cell.probes as Probes;
const identity = (cell: Cell) => JSON.stringify(cell);
function found<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`self-check: no ${what} in the logs`);
  return value;
}
function degradations(lanes: Lanes): readonly (readonly [string, Lanes, string, string?])[] {
  const inDefault = (chosen: Cell) => found(lanes.default.find((cell) => identity(cell) === identity(chosen)), 'matching default cell');
  // A masked half-value cut of a scenario's own plant: `Use ` and the first half of its value. The
  // baseline's single process orders cells deterministically, so the scenario comes from there.
  const halfCut = (cell: Cell) => {
    const value = item6Scalar(cell.sample as Item6Sample);
    return value.length > 1 ? 'Use ' + value.slice(0, Math.ceil(value.length / 2)) : undefined;
  };
  const planted = inDefault(found(lanes.baseline.find((cell) => root(cell) !== project && cell.kind === 'check' && cell.planted
    && probesOf(cell).some(([input, want]) => input === halfCut(cell) && want.includes('[REDACTED]'))), 'masked half-value cut'));
  const cutProbes = probesOf(planted).filter(([input]) => input !== halfCut(planted));
  if (cutProbes.length !== probesOf(planted).length - 1) throw new Error('self-check: the half-value cut is not exactly one probe');
  const control = inDefault(found(lanes.baseline.find((cell) => cell.kind === 'check' && root(cell) !== project
    && probesOf(cell).some(([input]) => input === 'Use inventory today.')), 'ordinary control'));
  const removed = inDefault(found(lanes.baseline.find((cell) => root(cell) !== project && root(cell) !== sweep && !cell.skipped), 'default cell'));
  const ordinal16 = found(lanes.default.find((cell) => root(cell) === project && cell.n === 16), 'default project ordinal 16');
  const exhaustive1 = found(lanes.exhaustive.find((cell) => root(cell) === project && cell.n === 1), 'exhaustive project ordinal 1');
  const port = found(lanes.default.find((cell) => root(cell) === representative && cell.scheme === 'https' && cell.port === 283
    && cell.position === 'mid'), 'default HTTPS port 283');
  const swept = lanes.baseline.filter((cell) => root(cell) === sweep);
  const replace = (target: Cell, by: Cell | undefined) => lanes.default.flatMap((cell) => cell === target ? by ? [by] : [] : [cell]);
  return [
    ['project ordinal 16 removed from the default lane', { ...lanes, default: replace(ordinal16, undefined) }, identity(ordinal16)],
    [`a planted scenario's masked half-value cut ${JSON.stringify(probesOf(planted).find(([input]) => input === halfCut(planted)))} removed`,
      { ...lanes, default: replace(planted, { ...planted, probes: cutProbes }) },
      identity(planted)],
    ['one ordinary control replaced by another', { ...lanes, default: replace(control, { ...control,
      probes: probesOf(control).map(([input, want]) => input === 'Use inventory today.' ? ['Use ordinary today.', want] : [input, want]) }) },
    identity(control)],
    ['one default cell removed', { ...lanes, default: replace(removed, undefined) }, identity(removed)],
    ['one executed default cell marked skipped', { ...lanes, default: replace(removed, { ...removed, skipped: true }) }, identity(removed)],
    ['one port removed from the default port test', { ...lanes, default: replace(port, undefined) }, portIdentity(port)],
    ['one project scenario removed from the exhaustive lane', { ...lanes,
      exhaustive: lanes.exhaustive.filter((cell) => cell !== exhaustive1) }, identity(exhaustive1)],
    // Every port cell missing at once must still be counted and reported, not overflow the collector.
    ['the exhaustive lane empty', { ...lanes, exhaustive: [] }, identity(found(swept[0], 'baseline port sweep cell')),
      `exhaustive port sweep: ${swept.length} cells missing, for example `],
  ];
}

const read = (path: string) => readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Cell);
const [baselinePath, defaultPath, exhaustivePath] = process.argv.slice(2);
if (!baselinePath || !defaultPath || !exhaustivePath) throw new Error('usage: coverageProof.ts <baseline> <default> <exhaustive>');
const lanes: Lanes = { baseline: read(baselinePath), default: read(defaultPath), exhaustive: read(exhaustivePath) };
const { failures, expected, ports } = prove(lanes);
console.log(`baseline ${lanes.baseline.length} cells (${lanes.baseline.filter((cell) => cell.skipped).length} skipped), `
  + `default ${lanes.default.length}, exhaustive ${lanes.exhaustive.length}; project subset ${expected}, default ports ${ports}`);
// The self-checks degrade the input lanes, so they run only once those lanes pass.
if (failures.length) {
  console.error(failures.join('\n'));
  process.exitCode = 1;
} else {
  console.log('coverage proof passed');
  for (const [name, degraded, lost, report] of degradations(lanes)) {
    let outcome: ReturnType<typeof prove>;
    try { outcome = prove(degraded); } catch (error) {
      console.error(`self-check threw instead of reporting: ${name}: ${String(error)}`);
      process.exitCode = 1;
      continue;
    }
    const { failures: rejected, missing } = outcome;
    const reported = rejected.find((line) => report ? line.startsWith(report) : /\d+ cells missing, for example /u.test(line));
    if (reported && missing.includes(lost)) console.log(`self-check rejected: ${name}, missing ${short(lost)} (${short(reported)})`);
    else {
      console.error(`self-check did not report the lost cell: ${name}`);
      process.exitCode = 1;
    }
  }
}
