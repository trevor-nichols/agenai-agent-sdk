import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync } from 'node:fs';
import { test, type TestContext, type TestOptions } from 'node:test';

type CredentialGroup = 'G-O1' | 'G-O2' | 'review37B';
type Case = { group: CredentialGroup; row: string; comparison: number };
const current = new AsyncLocalStorage<Case>();

function append(rows: readonly unknown[]) {
  const path = process.env.AGEN_AI_CASE_LOG;
  if (path && rows.length) appendFileSync(path, rows.map((row) => JSON.stringify(row) + '\n').join(''));
}

export function credentialCaseTest(group: CredentialGroup, options: TestOptions = {}) {
  return (row: string, run: (context: TestContext) => void | Promise<void>) => {
    if (options.skip) append([{ group, row, status: 'skipped' }]);
    return test(row, options, (context) => {
      if (!process.env.AGEN_AI_CASE_LOG) return run(context);
      return current.run({ group, row, comparison: 0 }, () => run(context));
    });
  };
}

export function logCredentialComparisons(
  input: readonly string[],
  output: readonly string[],
  splits: readonly number[] = [],
) {
  const cell = current.getStore();
  if (!cell) return;
  append(input.map((text, index) => ({
    group: cell.group,
    row: cell.row,
    comparison: cell.comparison++,
    status: 'executed',
    text,
    split: splits[index] ?? null,
    control: text === output[index] ? 'visible' : 'masked',
  })));
}
