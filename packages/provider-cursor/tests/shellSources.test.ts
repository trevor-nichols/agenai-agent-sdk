// ------------------------------------------------------------------------------------------------
//                shellSources.test.ts - When the installed SDK fires each shell output kind (drift check)
// ------------------------------------------------------------------------------------------------
// The provider takes a model shell call's text from one source per release (README "Shell
// sources"). This reads the installed SDK's own code and fails if a release changes when either
// kind fires: the shell callback only for a run whose action is a shell command, chunks by call ID
// only from 1.5.0, for stdout and stderr, and never inside a subagent's updates.

import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { compareHarnessVersions } from '@agen-ai/provider-kit';
import { cursorShellSource } from '../src/node/shellOutput.js';
import { cursorSdkRoot, installedCursorRelease } from './support/releaseRecords.js';

async function installed() {
  const esm = join(cursorSdkRoot(), 'dist/esm');
  const names = (await readdir(esm)).filter((name) => name.endsWith('.js'));
  const files = await Promise.all(names.map((name) => readFile(join(esm, name), 'utf8')));
  return { version: installedCursorRelease(), files };
}

// In 1.7.0 the same action constructor also handles resume.
const summarizeAction = /new (\w+\.\w+)\(\{action:(?:"resume"in \w+\?\{case:"resumeAction",value:new \w+\.\w+\}:)?\{case:"summarizeAction",value:new \w+\.\w+\}\}\)/u;

function assertShellSources(files: readonly string[], identifiedRelease: boolean) {
  const code = files.join('\n');
  // The callback's updates are built in one function, and only for a run whose action is a shell command.
  const factoryCalls = code.match(/\.shellOutputDelta\(\{case:"(?:stdout|stderr|exit)"/gu) ?? [];
  assert.equal(factoryCalls.length, 3, 'the SDK builds callback updates for stdout, stderr and exit only');
  const pattern = /"shellCommandAction"===(\w+)\.action\.case&&\1\.action\.value\.execId\)\{[^]{0,400}?\.execute\(\w+,\w+,\{execId:\w+\.execId\}\)[^]{0,400}?track\("handleShellStream",(\w+)\(/u;
  const chunk = files.filter((file) => pattern.test(file));
  assert.equal(chunk.length, 1, 'the callback stream starts only in the shell command action branch');
  assert.equal(code.split('track("handleShellStream",').length - 1, 1, 'only one module starts a shell stream');
  // The minifier reuses names across webpack modules, including shell-exec in the 1.7.0 executor chunk.
  const modules = chunk[0]!.split(/(?="\.\.?\/[^"]+"\(\w+,\w+,\w+\)\{)/u);
  const own = modules.find(source => source.startsWith('"./src/agent/local-executor.ts"'));
  assert(own && pattern.test(own), 'the shell stream forwarder belongs to the local executor');
  const producer = pattern.exec(own)![2]!;
  const start = own.search(new RegExp(`async function ${producer}\\(\\w+,\\w+,\\w+\\)\\{for await\\(const \\w+ of \\w+\\)switch\\(\\w+\\.event\\.case\\)\\{`, 'u'));
  assert(start >= 0, 'the callback producer is the shell stream forwarder');
  const body = own.slice(start, own.indexOf('function ', start + 'async function'.length));
  assert.equal((body.match(/\.shellOutputDelta\(/gu) ?? []).length, 3, 'every callback update comes from that forwarder');
  assert.equal((own.match(new RegExp(`[^\\w.]${producer}\\(`, 'gu')) ?? []).length, 2, 'the forwarder is defined once and called once');
  // Nothing in the SDK constructs a shell command action for a run it starts: the action's name
  // appears once in the whole bundle, quoted, in that branch, so no `{case:…}` or
  // `fromJson({shellCommandAction:…})` builds one, and its field name appears only in the message
  // descriptors, so none is built from the descriptor's field name either.
  assert.equal(code.split('shellCommandAction').length - 1, 1, 'the shell command action is named only where the callback branch reads it');
  assert.equal(code.split('"shellCommandAction"').length - 1, 1, 'the callback branch reads the action by its case name');
  const fieldNames = code.split('shell_command_action').length - 1;
  assert.equal(fieldNames, (code.match(/\|\d+ shell_command_action #\d+ action\|/gu) ?? []).length, 'the field name appears only in descriptors');

  const fieldNumbers = new Set([...code.matchAll(/\|(\d+) shell_command_action #\d+ action\|/gu)].map(match => match[1]));
  assert.equal(fieldNumbers.size, 1, 'the shell action has one field number in the installed descriptors');
  const [number] = fieldNumbers;
  const actionSelector = new RegExp(`case:[^,{}]{0,160}\\.fields\\.find\\(${number}\\)\\.localName`, 'u');
  assert.doesNotMatch(code, actionSelector, 'an action selector resolves the shell field by number');
  let builders = 0;
  for (const file of files) {
    for (const builder of file.matchAll(new RegExp(summarizeAction.source, 'gu'))) {
      builders++;
      assert(!file.includes(`${builder[1]}.fields.find(${number})`), 'the action builder resolves the shell field by number');
    }
  }

  assert(builders > 0, 'the installed SDK constructs the summarize action');
  assert.equal(builders, code.split('"summarizeAction"').length - 1, 'every summarize action constructor is checked');

  // Chunks by call ID: mapped from 1.5.0, for stdout and stderr only; dropped before it.
  const mapper = /case"toolCallDelta":\{const (\w+)=\w+\.message\.value,(\w+)=\1\.toolCallDelta;(.{0,400})/u.exec(code);
  assert(mapper, 'the update mapper handles tool call deltas');
  if (identifiedRelease) {
    const identified = /^if\("shellToolCallDelta"===(\w+)\?\.delta\.case\)\{const (\w+)=\1\.delta\.value\.delta;return"stdout"!==\2\.case&&"stderr"!==\2\.case\?null:\{type:"shell-tool-call-delta",callId:(\w+)\.callId,modelCallId:\3\.modelCallId,stream:\2\.case,content:\2\.value\.content\}/u.exec(mapper[3]!);
    assert(identified, 'the identified shell mapper preserves the call ID and emits stdout and stderr only');
    assert.deepEqual([identified[1], identified[3]], [mapper[2], mapper[1]], 'the mapper reads the delta and ID from the same tool call');
  } else {
    assert.match(mapper[3]!, /^if\("taskToolCallDelta"!==\w+\?\.delta\.case\)return null;/u);
    assert.equal(code.includes('type:"shell-tool-call-delta"'), false);
  }
  // A subagent's updates keep only text, thinking, tool and step kinds, never shell output.
  const nested = /case"text-delta":case"thinking-delta":case"thinking-completed":case"tool-call-started":case"tool-call-completed":case"partial-tool-call":case"step-started":case"step-completed":case"tool-requests-listed":return!0;default:return!1\}\}\(\w+\)\?\{type:"tool-call-delta"/u;
  assert.match(code, nested);
}

test('the installed SDK fires each shell output kind exactly where the source rule expects', async () => {
  const { version, files } = await installed();
  const identifiedRelease = compareHarnessVersions(version, '1.5.0') !== -1;
  assert.equal(cursorShellSource(version), identifiedRelease ? 'identified' : 'callback');
  assertShellSources(files, identifiedRelease);
});

test('the drift check rejects changes to shell action construction and call attribution', async (t) => {
  const { version, files } = await installed();
  const identifiedRelease = compareHarnessVersions(version, '1.5.0') !== -1;
  const cases = [{
    name: 'second call to the shell stream forwarder',
    pattern: /track\("handleShellStream",(\w+)\((\w+,\w+,\w+)\)\)/u,
    replacement: 'track("handleShellStream",$1($2),$1($2))',
    expected: /the forwarder is defined once and called once/u,
  }, {
    name: 'aliased shell descriptor',
    pattern: summarizeAction,
    replacement: '0?(T=>new T({action:{case:T.fields.find(5).localName,value:{}}}))($1):$&',
    expected: /an action selector resolves the shell field by number/u,
  }];
  if (identifiedRelease) cases.push({
    name: 'model call ID substituted for call ID',
    pattern: /type:"shell-tool-call-delta",callId:(\w+)\.callId,modelCallId:\1\.modelCallId/u,
    replacement: 'type:"shell-tool-call-delta",callId:$1.modelCallId,modelCallId:$1.modelCallId',
    expected: /the identified shell mapper preserves the call ID/u,
  });
  for (const { name, pattern, replacement, expected } of cases) {
    await t.test(name, () => {
      assert.equal(files.filter((file) => pattern.test(file)).length, 1);
      assert.throws(() => assertShellSources(files.map((file) => file.replace(pattern, replacement)), identifiedRelease), expected);
    });
  }
});
