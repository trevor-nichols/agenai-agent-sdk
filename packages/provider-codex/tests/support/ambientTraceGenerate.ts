// ------------------------------------------------------------------------------------------------
//                ambientTraceGenerate.ts - Writes the installed release's ambientTrace.json from Codex under strace, on Linux - Dependencies: ambientTraceRules, codexReleases, installedCodexTrace
// ------------------------------------------------------------------------------------------------

import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { groupCodexSweep } from './ambientSweepRules.js';
import { classifyCodexTrace } from './ambientTraceRules.js';
import { codexReleaseFile, codexReleaseOf } from './codexReleases.js';
import { installedCodexVersion } from './installedCodex.js';
import { installedCodexTrace, TRACE_SCENARIOS, type TraceScenario } from './installedCodexTrace.js';

/** Each release's trace record, in `releases/<version>/`. */
export const TRACE_RECORD_FILE = 'ambientTrace.json';

/** A parse that reads nothing proves nothing: every scenario runs Codex, which reads files and runs as its program. */
export function requireTraceRead(scenario: Pick<TraceScenario, 'name'>, trace: Readonly<{ files: readonly string[]; programs: readonly string[] }>): void {
  if (trace.files.length === 0 || trace.programs.length === 0) throw new Error(`The trace of "${scenario.name}" parsed no file or program of Codex.`);
}

/** The installed Codex traced once in `scenario`, classified; the trace file is removed. */
export async function tracedInstalledCodex(scenario: TraceScenario) {
  const directory = mkdtempSync(join(tmpdir(), 'codex-trace-output-'));
  try {
    const binary = realpathSync(execFileSync('which', ['codex'], { encoding: 'utf8' }).trim());
    const trace = await installedCodexTrace(join(directory, 'trace.txt'), binary, scenario);
    requireTraceRead(scenario, trace);
    return { ...classifyCodexTrace(trace.files, trace.programs, trace.roots), connects: trace.connects };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Every scenario traced `runs` times, the union of what they touched. */
export async function tracedScenarios(runs: number) {
  const traces = [];
  for (const scenario of TRACE_SCENARIOS) for (let run = 0; run < runs; run++) traces.push(await tracedInstalledCodex(scenario));
  return {
    unclassified: [...new Set(traces.flatMap((trace) => trace.unclassified))],
    connects: traces.flatMap((trace) => trace.connects),
    files: Object.assign({}, ...traces.map((trace) => trace.files)) as typeof traces[number]['files'],
    programs: Object.assign({}, ...traces.map((trace) => trace.programs)) as typeof traces[number]['programs'],
  };
}

/**
 * Usage, on Linux with strace: `node --import ./tests/support/homeGuard.mjs --import tsx tests/support/ambientTraceGenerate.ts [out.json]`,
 * by default the installed release's own record.
 */
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const version = await installedCodexVersion();
  const out = process.argv[2] ?? fileURLToPath(codexReleaseFile(codexReleaseOf(version), TRACE_RECORD_FILE));
  // What one trace touches varies with timing, so the record is three traces' union for each scenario.
  const { unclassified, files, programs } = await tracedScenarios(3);
  if (unclassified.length > 0) throw new Error(`Traced paths or programs no rule classifies:\n${unclassified.join('\n')}`);
  const source = `${version} (${process.arch} ${process.platform}) under strace -f, file and process calls, every connect and send failed: `
    + TRACE_SCENARIOS.map((scenario) => scenario.name).join('; ');
  writeFileSync(out, `${JSON.stringify({ source, files: groupCodexSweep(files), programs: groupCodexSweep(programs) }, null, 1)}\n`);
  console.log(`${Object.keys(files).length} files, ${Object.keys(programs).length} programs`);
}
