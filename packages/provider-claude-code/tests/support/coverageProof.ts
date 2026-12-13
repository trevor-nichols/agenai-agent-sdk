// ------------------------------------------------------------------------------------------------
//                coverageProof.ts - The default and exhaustive lanes against the old files' executed cells (EP-20261201-001 D15)
// ------------------------------------------------------------------------------------------------
// Usage, from the package directory:
//   node --import ./tests/support/homeGuard.ts --import tsx tests/support/coverageProof.ts <baseline> <default> <exhaustive>
// Each argument is a directory of case logs (caseLog.ts, AGEN_AI_CASE_LOG): the old files run at the instrumentation-only
// commit, then the default lane (`pnpm test`) and the exhaustive lane (`pnpm test:exhaustive`). For each restructured
// group it checks that the exhaustive lane ran exactly the baseline's cells, that the default lane ran exactly the baseline
// cells its specified selection keeps (coverageSelections.ts), every run of each kept case included, and that no lane
// skipped a cell. G-K1's words come from what the recordings publish, which is data: its exhaustive lane must hold every
// baseline cell and exactly the cells its logged texts give, and its default lane exactly the cells its own logged texts
// select, each default shard that logged cells having logged its own texts of every recording, and each shard's selecting the same.
// Self-checks show that a recording whose texts gain or lose a word gains or loses that word's default cells, and that one shard's
// texts alone differing is caught.
// Negative checks then remove what a weaker proof would miss while the group's global sets stay whole: a word one
// recording requires, one scheme's ports, and one shape's cells of one factor class; the default lane without the `fields` cells
// the `claude_code_mcp_fields_unreported` warning brought; and one shard's published-text rows without its cells. Each must be caught. It prints one line per group
// and per check, and exits non-zero when any check fails.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { factorClasses } from './credentialReplay.js';
import {
  blankSelection, interleavingSelection, matrixSelection, portSelection, publishedOutputs, replaySelection, structureExpected, structureWords,
  type Line, type Selection,
} from './coverageSelections.js';

const read = (directory: string): Line[] => readdirSync(directory).filter((name) => name.endsWith('.jsonl'))
  .flatMap((name) => readFileSync(join(directory, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Line));

/** Each group's lines, by the group they log under and the test file that ran them. */
const GROUPS: Readonly<Record<string, (line: Line) => boolean>> = {
  'G-K1 structure': (line) => line.group === 'structure',
  'G-K2 source matrix': (line) => line.group === 'matrix',
  'G-K3 replay': (line) => line.group === 'planted' && /^credentialReplay/u.test(String(line.file)),
  'C4 interleaving': (line) => line.group === 'planted' && line.file === 'credentialInterleaving.test.ts',
  'C4 blank values': (line) => line.group === 'blank',
  'C5 ports': (line) => line.group === 'port',
};

/** A cell's identity: everything it logs but the file that ran it and whether it was skipped. */
const identity = (line: Line) => JSON.stringify(Object.entries(line).filter(([key]) => key !== 'file' && key !== 'skipped').sort(([a], [b]) => a.localeCompare(b)));
const cells = (lines: readonly Line[]) => new Set(lines.filter((line) => line.skipped !== true).map(identity));
const missing = (want: Iterable<string>, have: ReadonlySet<string>) => [...want].filter((value) => !have.has(value));
const values = (lines: readonly Line[], key: string) => new Set(lines.map((line) => JSON.stringify(line[key])));

interface Lanes { readonly baseline: readonly Line[]; readonly chosen: readonly Line[]; readonly full: readonly Line[] }

/** What is wrong with a group's lanes, at most three of each kind. */
function failures({ baseline, chosen, full }: Lanes, keep: Selection): string[] {
  const [old, defaults, exhaustive] = [baseline, chosen, full].map(cells);
  const expected = new Set(baseline.filter((line) => line.skipped !== true && keep(line)).map(identity));
  return [
    ...(old!.size === 0 ? ['no baseline cells'] : []),
    ...missing(old!, exhaustive!).slice(0, 3).map((cell) => `exhaustive lacks ${cell}`),
    ...missing(exhaustive!, old!).slice(0, 3).map((cell) => `exhaustive adds ${cell}`),
    ...missing(expected, defaults!).slice(0, 3).map((cell) => `default lacks ${cell}`),
    ...missing(defaults!, expected).slice(0, 3).map((cell) => `default adds ${cell}`),
    ...[baseline, chosen, full].flatMap((lines) => lines.filter((line) => line.skipped === true)).slice(0, 3).map((line) => `skipped ${identity(line)}`),
  ];
}

const [baselineDirectory, defaultDirectory, exhaustiveDirectory] = process.argv.slice(2);
if (!baselineDirectory || !defaultDirectory || !exhaustiveDirectory) throw new Error('Usage: coverageProof.ts <baseline> <default> <exhaustive>');
const all = { baseline: read(baselineDirectory), chosen: read(defaultDirectory), full: read(exhaustiveDirectory) };
/** The published texts each lane's structure test logged: what G-K1's cells are computed from. */
const texts = (lines: readonly Line[]) => lines.filter((line) => line.evidence === true && line.group === 'structure');
interface Texts { readonly chosen: readonly Line[]; readonly full: readonly Line[] }
const evidence: Texts = { chosen: texts(all.chosen), full: texts(all.full) };
const logs = { baseline: all.baseline.filter((line) => line.evidence !== true), chosen: all.chosen.filter((line) => line.evidence !== true),
  full: all.full.filter((line) => line.evidence !== true) };
const SELECTIONS: Readonly<Record<string, Selection>> = {
  'G-K2 source matrix': matrixSelection(),
  'G-K3 replay': replaySelection(),
  'C4 interleaving': interleavingSelection(),
  'C4 blank values': blankSelection(),
  'C5 ports': portSelection(),
};
const lanes = (group: string, chosen = logs.chosen): Lanes => {
  const select = GROUPS[group]!;
  return { baseline: logs.baseline.filter(select), chosen: chosen.filter(select), full: logs.full.filter(select) };
};

/** Each file's own logged texts, by the file that logged them: each of the default lane's shards logs every recording's. */
const shards = (lines: readonly Line[]) => [...Map.groupBy(lines, (line) => String(line.file)).entries()];
const same = (left: ReadonlySet<string>, right: ReadonlySet<string>) => left.size === right.size && missing(left, right).length === 0;

/**
 * G-K1: every baseline cell in the exhaustive lane, which holds exactly what its logged texts give; the default lane, what its own
 * select, each shard's texts selecting the same cells.
 */
function structureProblems({ baseline, chosen, full }: Lanes, published: Texts): string[] {
  const [old, defaults, exhaustive] = [baseline, chosen, full].map(cells);
  const justified = new Set(structureExpected(published.full, 'exhaustive').map(identity));
  const selections = shards(published.chosen).map(([file, rows]) => [file, new Set(structureExpected(rows, 'default').map(identity))] as const);
  const selected = selections[0]?.[1] ?? new Set<string>();
  const disagreeing = selections.filter(([, selection]) => !same(selection, selected)).map(([file]) => file);
  // Each shard that logged cells logged its own texts of every recording, which its cells are selected from.
  const recordings = [...new Set(baseline.map((line) => line.recording))];
  const texts = new Map(shards(published.chosen));
  const textless = [...new Set(chosen.map((line) => String(line.file)))].flatMap((file) => {
    const lacking = recordings.filter((recording) => !texts.get(file)?.some((row) => row.recording === recording));
    return lacking.length ? [`${file} logged cells without the published texts of ${lacking.slice(0, 3).map(String).join(', ')}`] : [];
  });
  const unevidenced = [...new Set(baseline.map((line) => line.recording))]
    .filter((recording) => !published.chosen.some((line) => line.recording === recording) || !published.full.some((line) => line.recording === recording));
  return [
    ...(old!.size === 0 ? ['no baseline cells'] : []),
    ...unevidenced.slice(0, 3).map((recording) => `no published texts of ${String(recording)}`),
    ...(structureWords(published.chosen).join(' ') === structureWords(published.full).join(' ') ? [] : ['the lanes\' logged texts give different words']),
    ...disagreeing.slice(0, 3).map((file) => `${file}'s logged texts select other default cells than ${String(selections[0]?.[0])}'s`),
    ...textless.slice(0, 3),
    ...missing(old!, exhaustive!).slice(0, 3).map((cell) => `exhaustive lacks baseline ${cell}`),
    ...missing(justified, exhaustive!).slice(0, 3).map((cell) => `exhaustive lacks ${cell}`),
    ...missing(exhaustive!, justified).slice(0, 3).map((cell) => `exhaustive adds ${cell}, which its logged texts do not give`),
    ...missing(selected, defaults!).slice(0, 3).map((cell) => `default lacks ${cell}`),
    ...missing(defaults!, selected).slice(0, 3).map((cell) => `default adds ${cell}`),
    ...[baseline, chosen, full].flatMap((lines) => lines.filter((line) => line.skipped === true)).slice(0, 3).map((line) => `skipped ${identity(line)}`),
  ];
}
const problems = (group: string, given: Lanes, published = evidence) =>
  (group === 'G-K1 structure' ? structureProblems(given, published) : failures(given, SELECTIONS[group]!));

let failed = false;
for (const group of Object.keys(GROUPS)) {
  const found = problems(group, lanes(group));
  failed ||= found.length > 0;
  const { baseline, chosen, full } = lanes(group);
  process.stdout.write(`${found.length ? 'FAIL' : 'ok'} ${group}: baseline ${cells(baseline).size}, exhaustive ${cells(full).size}, `
    + `default ${cells(chosen).size} cells${found.length ? `\n  ${found.join('\n  ')}` : ''}\n`);
}

/** A negative check: the default lane without `dropped`, whose global sets on `keys` stay whole, must fail its group, which passes whole. */
function negative(name: string, group: string, dropped: (line: Line) => boolean, keys: readonly string[]): void {
  const { chosen } = lanes(group);
  const kept = chosen.filter((line) => !dropped(line));
  const whole = keys.every((key) => missing(values(chosen, key), values(kept, key)).length === 0);
  const passes = problems(group, lanes(group)).length === 0;
  const caught = passes && kept.length < chosen.length && whole && problems(group, lanes(group, kept)).length > 0;
  failed ||= !caught;
  process.stdout.write(`${caught ? 'ok' : 'FAIL'} negative: without ${name}, ${group} fails while its global ${keys.join(' and ')} sets stay whole`
    + `${passes ? '' : ' (not shown: the group fails whole)'}\n`);
}

const structure = lanes('G-K1 structure').chosen.filter((line) => line.run === 'planted');
const word = structure.find((line) => structure.some((other) => other.word === line.word && other.recording !== line.recording));
negative(`${JSON.stringify(word?.word)} in ${String(word?.recording)}`, 'G-K1 structure',
  (line) => line.word === word?.word && line.recording === word?.recording, ['word', 'recording']);
negative('the http ports', 'C5 ports', (line) => line.scheme === 'http', ['written']);
const interleaved = lanes('C4 interleaving').chosen;
const pairs = [...values(interleaved, 'shape')].flatMap((shape) => factorClasses.map((members, index) => ({ shape: JSON.parse(shape) as string, index,
  drop: (line: Line) => line.shape === JSON.parse(shape) && members.some((route) => route.name === line.route) })));
const pair = pairs.find(({ drop }) => interleaved.some(drop) && ['shape', 'route']
  .every((key) => missing(values(interleaved, key), values(interleaved.filter((line) => !drop(line)), key)).length === 0));
negative(`${String(pair?.shape)} on factor class ${String(pair?.index)}'s routes`, 'C4 interleaving', pair?.drop ?? (() => false), ['shape', 'route']);
negative('the "fields" cells', 'G-K1 structure', (line) => line.run === 'planted' && line.word === 'fields', ['recording']);
{
  // A shard's published-text rows gone, its cells kept: the other shards' texts must not stand in for its own.
  const shard = String(evidence.chosen[0]?.file);
  const passes = problems('G-K1 structure', lanes('G-K1 structure')).length === 0;
  const caught = passes && lanes('G-K1 structure').chosen.some((line) => line.file === shard)
    && problems('G-K1 structure', lanes('G-K1 structure'), { ...evidence, chosen: evidence.chosen.filter((line) => line.file !== shard) }).length > 0;
  failed ||= !caught;
  process.stdout.write(`${caught ? 'ok' : 'FAIL'} negative: without ${shard}'s published-text rows, its cells kept, G-K1 structure fails${passes ? '' : ' (not shown: the group fails whole)'}\n`);
}

/** A self-check of G-K1's default rule: texts `changed` from the candidate's give `recording` default cells of `word` only when `gains`. */
function selfCheck(name: string, changed: readonly Line[], recording: unknown, word: string | undefined, gains: boolean): void {
  const has = (published: readonly Line[]) => structureExpected(published, 'default').some((line) => line.recording === recording && line.word === word);
  const ok = word !== undefined && has(evidence.chosen) !== gains && has(changed) === gains;
  failed ||= !ok;
  process.stdout.write(`${ok ? 'ok' : 'FAIL'} self-check: ${name}\n`);
}
const edited = (recording: unknown, edit: (outputs: ReturnType<typeof publishedOutputs>) => unknown[]) => evidence.chosen.map((line) => (
  line.recording === recording ? { ...line, texts: [JSON.stringify(edit(publishedOutputs(line))), ...(line.texts as string[]).slice(1)] } : line));
const recordings = [...new Set(evidence.chosen.map((line) => line.recording))];
const gainedIn = recordings[0];
selfCheck(`a recording whose logged texts gain "quokka" (${String(gainedIn)}) gains its default cell`, edited(gainedIn, (outputs) => [...outputs,
  { kind: 'event', event: { type: 'runtime.warning', payload: { code: 'quokka' } } }]), gainedIn, 'quokka', true);
const oneShard = String(evidence.chosen.find((line) => line.recording === gainedIn)?.file);
const shardOnly = evidence.chosen.map((line) => (line.recording === gainedIn && line.file === oneShard
  ? { ...line, texts: [JSON.stringify([...publishedOutputs(line), { kind: 'event', event: { type: 'runtime.warning', payload: { code: 'quokka' } } }]),
    ...(line.texts as string[]).slice(1)] } : line));
const shardCaught = problems('G-K1 structure', lanes('G-K1 structure'), { ...evidence, chosen: shardOnly }).some((problem) => problem.includes('select other default cells'));
failed ||= !shardCaught;
process.stdout.write(`${shardCaught ? 'ok' : 'FAIL'} self-check: texts of ${String(gainedIn)} that gain "quokka" in ${oneShard}'s log alone make the shards disagree\n`);
const wordsOf = (outputs: readonly unknown[]) => structureWords([{ texts: [JSON.stringify(outputs)] }]);
const publishers = (word: string) => recordings.filter((recording) => wordsOf(evidence.chosen.filter((line) => line.recording === recording)
  .flatMap(publishedOutputs)).includes(word));
const lost = ['fields', ...structureWords(evidence.chosen)].find((word) => publishers(word).length === 1);
const lostIn = lost === undefined ? undefined : publishers(lost)[0];
selfCheck(`a recording whose logged texts lose "${String(lost)}" (${String(lostIn)}) loses its default cells`,
  edited(lostIn, (outputs) => outputs.filter((output) => !wordsOf([output]).includes(lost!))), lostIn, lost, false);
process.exitCode = failed ? 1 : 0;
