import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { cases, expectations, sourceRowName } from './credentialSourceCases.js';
import { credentialSourceContract } from './credentialSourceExpectations.js';
import { claimOracle } from './d56Oracle.js';

type Cell = Readonly<{
  group: 'G-O1' | 'G-O2' | 'review37B';
  row: string;
  status: 'executed' | 'skipped';
  text?: string;
  split?: number | null;
  control?: 'masked' | 'visible';
  comparison?: number;
}>;

const [basePath, defaultPath, exhaustivePath] = process.argv.slice(2);
assert.ok(basePath && defaultPath && exhaustivePath, 'Pass the baseline, default and exhaustive AGEN_AI_CASE_LOG paths.');

function read(path: string): Cell[] {
  const cells = readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Cell);
  assert.ok(cells.length > 0, path);
  return cells;
}

const contract = 'each source matches the independent admission and spelling contract and has a public fixture';
const rowID = ({ group, row }: Pick<Cell, 'group' | 'row'>) => JSON.stringify([group, row]);
const cellID = (cell: Cell) => JSON.stringify([
  cell.group, cell.row,
  // The exact-set test sorts its route keys. New credential sources can change a key's index in that list.
  cell.row === contract ? null : cell.comparison,
  cell.text, cell.split, cell.control,
]);

function executed(cells: readonly Cell[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const cell of cells) {
    if (cell.status !== 'executed') continue;
    const key = cellID(cell);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function contains(actual: ReadonlyMap<string, number>, required: ReadonlyMap<string, number>, name: string) {
  for (const [id, count] of required) {
    assert.ok((actual.get(id) ?? 0) >= count, `${name} omitted ${id}`);
  }
}

// The public contract is independent of the registration selectors and the current log's set of rows.
const vocabulary = {
  '0020': [8, 15, 16], '0009': [8, 16], '0085': [8], '00A0': [16], '2028': [15], 'FEFF': [16],
};
const vocabularyRows = Object.entries(vocabulary).flatMap(([code, lengths]) => lengths.flatMap((length) =>
  ['padding', 'separator'].map((where) => `U+${code} ${where} / token ${length}`)));
const mapSources = new Set(['configurationMap', 'hostEnvironment', 'configuredUrlQuery', 'rawUrlQuery', 'savedAccountMetadata',
  'openCodeAuthMetadata', 'serviceEnvironment', 'claudeMcpEnvironment', 'claudeSettingsEnvironment']);
const headerSources = ['configurationHeader', 'googleHeader', 'otlpHeader', 'anthropicHeader', 'claudeMcpHeader'];
const sourceRows = [
  ...Object.entries(credentialSourceContract).flatMap(([source, [, , , written]]) =>
    ['decoded', ...written ?? []].map((spelling) => `${source} / escaped / ${mapSources.has(source) ? 'apiToKen' : 'Authorization'} / ${spelling}`)),
  ...[...mapSources].flatMap((source) => ['tokenDirectory', 'PWD'].map((field) => `${source} / padded / ${field} / decoded`)),
  ...headerSources.flatMap((source) => ['genuineScheme / X-Note', 'singleTokenScheme / X-Release-Version', 'padded / Proxy-Authorization',
    'padded / X-Auth-Token'].map((branch) => `${source} / ${branch} / decoded`)),
  ...[...headerSources, 'resolvedConfigurationHeader', 'application', 'inheritedProxy', 'savedAccountReport']
    .map((source) => `${source} / genuineScheme / Authorization / decoded`),
];
const representativeRows = new Set([
  ...vocabularyRows.map((row) => rowID({ group: 'G-O1', row })),
  ...sourceRows.map((row) => rowID({ group: 'G-O2', row })),
]);
const freshParts = [
  { group: 'G-O1', row: 'a fresh part beginning inside a protected key masks the run and keeps ordinary trailing text',
    text: '-value-0000-scheme-start-cut next line', split: 19 },
  { group: 'G-O2', row: 'a fresh native part starting inside an opaque key keeps the text that follows it',
    text: '-value-0000-fresh-native-part next line', split: 20 },
] as const;
const freshCells: Cell[] = freshParts.flatMap((cell): Cell[] => [
  { ...cell, comparison: 0, status: 'executed', control: 'masked' },
  { ...cell, comparison: 1, status: 'executed', text: 'ordinary next line', split: 9, control: 'visible' },
]);
// The 7-character rows are new in the default lane. Pin the sorted identity multisets recorded at the
// reviewed head, including text, split, expected outcome and occurrence. The baseline has no matching rows.
const sevenCharacterRows = {
  'U+0020 padding / token 7': 'b36ba4c8404fb4248e39a35b9613a9c219c9e78da3b598649a52810b7f0c180b',
  'U+0020 separator / token 7': '52848457918baa4cc0b38e79202bf332cabce4a8cc8b91d567ceb7724ae092ef',
};
const isSevenCharacterRow = ({ group, row }: Cell) => group === 'G-O1' && Object.hasOwn(sevenCharacterRows, row);

function defaultReplays(cell: Cell): boolean {
  if (representativeRows.has(rowID(cell))) return true;
  if (cell.group === 'G-O1') return !/^U\+\p{ASCII_Hex_Digit}+ (?:padding|separator) \/ token [0-9]+$/u.test(cell.row);
  const [source, , , spelling] = cell.row.split(' / ');
  return cell.group !== 'G-O2' || spelling === undefined || !Object.hasOwn(credentialSourceContract, source!);
}

const baseline = read(basePath);
const normal = read(defaultPath);
const exhaustive = read(exhaustivePath);
const baselineExecuted = baseline.filter(({ status }) => status === 'executed');
const allExecuted = exhaustive.filter(({ status }) => status === 'executed');
const defaultExecuted = normal.filter(({ status }) => status === 'executed');
const fileExpressionClaims = new Map(cases.filter(({ source }) =>
  source === 'credentialFileExpression' || source === 'inferredFileExpression')
  .map((row) => [sourceRowName(row), expectations(row.source, row.shape, row.plant).claims]));
// Keep each baseline probe. Recalculate the two consumed file-expression routes under the current claims.
const baselineRequired = baselineExecuted.map((cell): Cell => {
  const claims = cell.group === 'G-O2' ? fileExpressionClaims.get(cell.row) : undefined;
  if (!claims || cell.text === undefined) return cell;
  return { ...cell, control: claimOracle([cell.text], claims) === cell.text ? 'visible' : 'masked' };
});
function verifyCoverage(normal: readonly Cell[], exhaustive: readonly Cell[]) {
  const baselineRows = new Set(baselineExecuted.map(rowID));
  for (const cell of [...normal, ...exhaustive]) {
    if (cell.status === 'skipped') assert.ok(!baselineRows.has(rowID(cell)), `Previously executed row skipped: ${rowID(cell)}`);
  }
  contains(executed(exhaustive), executed(baselineRequired), 'exhaustive');
  const fullRows = new Set(exhaustive.filter(({ status }) => status === 'executed').map(rowID));
  for (const row of representativeRows) assert.ok(fullRows.has(row), `Exhaustive omitted representative row ${row}`);
  const expected = executed([...exhaustive.filter(defaultReplays), ...freshCells]);
  const actual = executed(normal.filter((cell) => !isSevenCharacterRow(cell)));
  contains(actual, expected, 'default');
  contains(expected, actual, 'default includes unexpected comparison');
  for (const [row, digest] of Object.entries(sevenCharacterRows)) {
    const cells = normal.filter((cell) => cell.status === 'executed' && isSevenCharacterRow(cell) && cell.row === row).map(cellID).sort();
    assert.equal(cells.length, 498, row);
    assert.equal(createHash('sha256').update(cells.join('\n')).digest('hex'), digest, row);
  }
}

verifyCoverage(normal, exhaustive);
const changedFileExpressions = baselineRequired.filter((cell, index) => cell.control !== baselineExecuted[index]!.control);
const tokenSeven = normal.findIndex((cell) => cell.group === 'G-O1' && cell.row === 'U+0020 padding / token 7' && cell.comparison === 0);
const reviewVisible = normal.findIndex((cell) => cell.group === 'review37B' && cell.status === 'executed' && cell.control === 'visible');
assert.ok(tokenSeven >= 0 && reviewVisible >= 0);
assert.throws(() => verifyCoverage(normal.filter((_, index) => index !== tokenSeven), exhaustive), /U\+0020 padding \/ token 7/u);
assert.throws(() => verifyCoverage(normal.filter((_, index) => index !== reviewVisible), exhaustive), /default omitted.*review37B/u);
process.stdout.write('Coverage proof rejected a missing token-7 comparison and a missing ordinary review37B comparison.\n');
process.stdout.write(`The file-expression rule changed ${changedFileExpressions.length} baseline outcomes and retained their inputs.\n`);

for (const group of ['G-O1', 'G-O2', 'review37B']) {
  const original = baselineExecuted.filter((cell) => cell.group === group);
  const full = allExecuted.filter((cell) => cell.group === group);
  const selected = defaultExecuted.filter((cell) => cell.group === group);
  assert.ok(original.length > 0 && full.length > 0 && selected.length > 0, group);
  assert.deepEqual(new Set(selected.map(({ control }) => control)), new Set(original.map(({ control }) => control)), group);
  process.stdout.write(`${group} preserved ${original.length} baseline comparisons in ${full.length} exhaustive comparisons. `
    + `The default ran ${selected.length} comparisons across ${new Set(selected.map(rowID)).size} rows.\n`);
}
