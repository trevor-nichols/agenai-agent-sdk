// ------------------------------------------------------------------------------------------------
//                sweepReads.test.ts - The reads the census sweep resolves, in the shapes Claude's modules use (census sweep)
// ------------------------------------------------------------------------------------------------
// Each snippet is a read shaped as the installed Claude Code writes it (its bundled OpenTelemetry
// exporters, the self-hosted runner, proxy-from-env): the sweep must report every name it can reach,
// and no rule may settle a header map as plain configuration. Synthetic code only.

import assert from 'node:assert/strict';
import test from 'node:test';

import { claudeCodeComputedReads } from './support/claudeSweep.js';
import { CLAUDE_CODE_VARIABLE_RULES } from './support/claudeSweepRules.js';

const reads = (code: string) => [...claudeCodeComputedReads(code)].sort();

test('a template read is found on any binding and as a call\'s argument, its substitutions resolved where the module binds them', () => {
  assert.deepEqual(reads('function _l(e){let t=getStringFromEnv(`OTEL_EXPORTER_OTLP_${e}_HEADERS`);return t}'), ['OTEL_EXPORTER_OTLP_*_HEADERS']);
  assert.deepEqual(reads('let n=process.env[`OTEL_EXPORTER_OTLP_${t}_HEADERS`]?.trim()'), ['OTEL_EXPORTER_OTLP_*_HEADERS']);
  assert.deepEqual(reads('function xe(o,n){return o[`OTEL_EXPORTER_OTLP_${n}_CLIENT_KEY`]}'), ['OTEL_EXPORTER_OTLP_*_CLIENT_KEY']);
  assert.deepEqual(reads('const PREFIX="OTEL_EXPORTER_OTLP";let r=cfg?.[`${PREFIX}_TRACES_HEADERS`]'), ['OTEL_EXPORTER_OTLP_TRACES_HEADERS']);
  assert.deepEqual(reads('const SIGNALS={a:"LOGS",b:"METRICS"};let r=readEnv(`OTEL_EXPORTER_OTLP_${SIGNALS[k]}_HEADERS`,1)'),
    ['OTEL_EXPORTER_OTLP_LOGS_HEADERS', 'OTEL_EXPORTER_OTLP_METRICS_HEADERS']);
});

test('a template written, deleted or given to an object literal is no read', () => {
  assert.deepEqual(reads('delete process.env[`OTEL_${e}_UNSET`];process.env[`OTEL_${e}_SET`]="1";let o={[`OTEL_${e}_KEY`]:1};o[`OTEL_${e}_PUT`]=2'), []);
});

test('joined name parts are read as the name they join to', () => {
  assert.deepEqual(reads('let s=process.env[["SELF_HOSTED","RUNNER_POOL_SECRET"].join("_")]'), ['SELF_HOSTED_RUNNER_POOL_SECRET']);
});

test('a case helper reads both cases of each literal it is called with, a joined literal as a wildcard', () => {
  const code = 'function Tn(e){return process.env[e.toLowerCase()]||process.env[e.toUpperCase()]||""}let p=Tn(n+"_proxy"),a=Tn("all_proxy"),x=Tn("no_proxy")';
  assert.deepEqual(reads(code), ['*_PROXY', '*_proxy', 'ALL_PROXY', 'NO_PROXY', 'all_proxy', 'no_proxy']);
});

test('no rule settles a header map as plain configuration', () => {
  const plain = CLAUDE_CODE_VARIABLE_RULES.find((rule) => rule.id === 'plain')!;
  for (const name of ['OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_TRACES_HEADERS', 'ANTHROPIC_CUSTOM_HEADERS']) assert.equal(plain.test(name), false, name);
  assert.equal(plain.test('OTEL_METRIC_EXPORT_INTERVAL'), true);
});
