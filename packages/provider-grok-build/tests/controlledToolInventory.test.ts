// ------------------------------------------------------------------------------------------------
//                controlledToolInventory.test.ts - Independent native tool filters and rule evidence
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createControlReceipt } from '@agen-ai/provider-kit';

import { grokBuildControlSchema, parseGrokBuildControlReceipt } from '../src/controlReceipt.js';
import { grokBuildOptions } from '../src/node/controls/help.js';
import { grokBuildControlledArguments, grokBuildLaunchOptionsFromHelp } from '../src/node/controls/launchOptions.js';

const help = `Options:
  --tools <TOOLS>
      [possible values: read_file, grep, Read, unknown]
  --disallowed-tools <TOOLS>
      [possible values: write, task, Write]
  --deny <RULE>
      [possible values: Glob, Write, task]`;

test('the inventory writer checks each installed syntax and value list separately at launch', () => {
  const launch = {
    ...grokBuildLaunchOptionsFromHelp(grokBuildOptions(help)),
    command: 'fixture', version: 'fixture', channel: 'stable', build: 'test', platform: 'test', permissionModes: [], check() {},
  };
  assert.deepEqual(launch.includedToolIds, ['read_file', 'grep']);
  assert.ok(Object.isFrozen(launch.includedToolIds));
  assert.deepEqual(launch.toolIds, ['task', 'write']);
  assert.deepEqual(launch.denyRules, ['Write', 'Glob']);
  assert.deepEqual(grokBuildControlledArguments(launch, undefined, {
    tools: ['grep', 'read_file'], denyRules: ['Write'], disallowedTools: ['task'],
  }), ['--disallowed-tools', 'task', '--deny', 'Write', '--tools', 'grep,read_file']);
  for (const choice of [
    { tools: ['task'] }, { disallowedTools: ['grep'] }, { denyRules: ['Bash(git *)'] },
    { disallowedTools: ['write'], denyRules: ['Write'] },
  ] as const) assert.throws(() => grokBuildControlledArguments(launch, undefined, choice));
  for (const declaration of [
    '--tools <RULE>', '--tools <TOOLS>\n  --tools <TOOLS>', '--tools <TOOLS>\n    [possible values: Read]',
    '--tools <TOOLS>\n    [possible values: grep, grep]', '--allowedTools <RULE>', '--disallowedTools <RULE>',
  ]) {
    const result = grokBuildLaunchOptionsFromHelp(grokBuildOptions('  ' + declaration));
    assert.deepEqual(result.launchOptions, [], declaration);
  }
});

function receipt(field: 'tools' | 'disallowedTools' | 'denyRules', value: readonly string[]) {
  const observer = createControlReceipt(grokBuildControlSchema, {
    launchId: 'launch', proposalRevision: 'revision', runtime: { route: 'harness-login', version: 'fixture' },
    selection: { sessionIdentity: 'provider-assigned', model: 'fixture', samplingModel: 'fixture', [field]: value },
    requireBeforeInput: [],
  });
  observer.sent(field, 'launch.' + field, value);
  return observer.receipt();
}

test('revision 6 preserves exact launch values without expanding revision 5 or asserting enforcement', () => {
  const previous = (wire: ReturnType<typeof receipt>) => ({
    ...wire, schemaRevision: 5,
    fields: wire.fields.filter(row => !['tools', 'nativeSources', 'sandboxProfile'].includes(row.field)),
  });
  const old = previous(receipt('disallowedTools', ['web_fetch', 'list_dir']));
  assert.deepEqual(parseGrokBuildControlReceipt(old), old);
  for (const [field, value] of [
    ['tools', ['read_file', 'grep']], ['disallowedTools', ['write']], ['denyRules', ['Write', 'Glob', 'Bash(git *)']],
  ] as const) {
    const wire = receipt(field, value);
    assert.deepEqual(parseGrokBuildControlReceipt(wire), wire);
    assert.equal(wire.fields.find(item => item.field === field)?.outcome, 'unavailable');
    assert.throws(() => parseGrokBuildControlReceipt(previous(wire)), TypeError);
    const observations = wire.observations.map(event => event.kind === 'sent' ? { ...event, value: ['unknown'] } : event);
    assert.throws(() => parseGrokBuildControlReceipt({ ...wire, observations }), TypeError);
  }
});
