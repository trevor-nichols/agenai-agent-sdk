// ------------------------------------------------------------------------------------------------
//                provenanceBreaks.test.ts - Deliberate breaks of signal and owner provenance, each rejected by the census
// ------------------------------------------------------------------------------------------------
// Each break replaces one source text in memory only and asserts the census names exactly the wait or write it broke, so a
// provenance mutation in any class (the parent's ruling) turns the suite red.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { CLAUDE_CODE_SOURCE_ROOT, claudeCodeProgram, claudeCodeProvenanceViolations } from './support/provenanceCensus.js';

const base = claudeCodeProgram();

/** `file`'s source with each `from` replaced once by its `to` (each must be there exactly once), and the census's verdict on it. */
function broken(file: string, edits: readonly (readonly [from: string, to: string])[]): string[] {
  const path = `${CLAUDE_CODE_SOURCE_ROOT}/${file}`;
  let source = readFileSync(path, 'utf8');
  for (const [from, to] of edits) {
    assert.equal(source.split(from).length, 2, `${file} holds the break's anchor once: ${from}`);
    source = source.replace(from, to);
  }
  return claudeCodeProvenanceViolations(claudeCodeProgram(new Map([[path, source]]), base));
}

const BREAKS: readonly (readonly [label: string, file: string, from: string, to: string, expected: readonly string[]])[] = [
  // A lifetime or unrelated signal at a wait or join.
  ['the joined sign-out waits on the instance\'s lifetime', 'authentication/signOut.ts',
    'waitForClaudeCodeCaller(existing.receipt, signal,', 'waitForClaudeCodeCaller(existing.receipt, input.ownerSignal,',
    ['wait authentication/signOut.ts run: existing.receipt: not its caller\'s signal']],
  ['an interrupt caller waits on the instance\'s lifetime', 'session/runtime.ts',
    'waitForClaudeCodeCaller(wait, signal, (): typeof pending', 'waitForClaudeCodeCaller(wait, input.instance, (): typeof pending',
    ['wait session/runtime.ts interrupt: wait: not its caller\'s signal']],
  ['close joins its attempt with the instance\'s lifetime', 'session/runtime.ts',
    'cycle.close(opening, { signal, leave })', 'cycle.close(opening, { signal: input.instance, leave })',
    ['wait session/cleanup.ts call: work: not its caller\'s signal']],
  ['compaction waits on an unrelated signal', 'ports/compaction.ts',
    'settle(input, execution, output), input.signal,', 'settle(input, execution, output), new AbortController().signal,',
    ['wait ports/compaction.ts invokeOperation: settle: not its caller\'s signal']],
  ['a turn\'s entry drops its caller from its waits', 'session/runtime.ts',
    'canceled.signal, ...(signal ? [signal] : []),', 'canceled.signal,',
    ['wait session/native.ts abortable: promise: not its caller\'s signal',
      'wait session/runtime.ts confirmPlan: core.modes.confirmed: not its caller\'s signal',
      'wait session/runtime.ts enter: Promise.resolve: not its caller\'s signal',
      'wait session/runtime.ts enter: claudeCodeUserMessage: not its caller\'s signal',
      'wait session/runtime.ts enter: planned: not its caller\'s signal',
      'wait session/runtime.ts enter: withinClose: not its caller\'s signal']],
  ['the pre-input sandbox check depends only on its own deadline', 'controls/startup.ts',
    'createAbortScope({ callerSignal: signal, deadline:', 'createAbortScope({ deadline:',
    ['wait session/native.ts abortable: promise: not its caller\'s signal']],
  ['the joined subagent stop waits on a timer', 'session/subagentStop.ts',
    'waitForClaudeCodeCaller(wait, signal, undefined, leave)', 'waitForClaudeCodeCaller(wait, AbortSignal.timeout(1_000), undefined, leave)',
    ['wait session/subagentStop.ts stopClaudeCodeSubagent: wait: not its caller\'s signal']],
  ['the shared catalog read ends on a signal no caller holds', 'ports/modelCatalog.ts',
    'signal.addEventListener(\'abort\', abort, { once: true });', 'new AbortController().signal.addEventListener(\'abort\', abort, { once: true });',
    ['wait ports/nativeQuery.ts run: read: not its caller\'s signal', 'wait session/native.ts abortable: promise: not its caller\'s signal',
      'wait ports/nativeQuery.ts run: input.loadSdk: not its caller\'s signal']],
  ['the controlled discovery deadline drops its caller', 'controls/discovery.ts',
    'callerSignal: input.signal', 'callerSignal: new AbortController().signal',
    ['wait session/native.ts abortable: promise: not its caller\'s signal',
      'wait ports/nativeQuery.ts run: input.loadSdk: not its caller\'s signal',
      'wait ports/nativeQuery.ts run: read: not its caller\'s signal',
      'wait driver.ts probe: pending.promise: not its caller\'s signal']],
  ['the destructured executable probe uses only a timer', 'controls/discovery.ts',
    'await probe(lifetime)', 'await probe(AbortSignal.timeout(1_000))',
    ['wait driver.ts probe: pending.promise: not its caller\'s signal']],
  ['the controlled opening deadline takes only the instance signal', 'session/open.ts',
    'callerSignal: caller,', 'callerSignal: options.instance,',
    ['wait session/native.ts abortable: promise: not its caller\'s signal', 'wait session/runtime.ts selectMode: applied: not its caller\'s signal']],
  ['the ordinary opening drops its caller when no deadline applies', 'session/open.ts',
    'deadline?.signal ?? caller', 'deadline?.signal ?? options.instance',
    ['wait session/native.ts abortable: promise: not its caller\'s signal', 'wait session/runtime.ts selectMode: applied: not its caller\'s signal']],
  // `undefined` at a join, or for the caller's signal on the way to one.
  ['the joined sign-out gets undefined', 'authentication/signOut.ts',
    'waitForClaudeCodeCaller(existing.receipt, signal,', 'waitForClaudeCodeCaller(existing.receipt, undefined,',
    ['wait authentication/signOut.ts run: existing.receipt: no signal']],
  ['the joined status read gets undefined', 'authentication/index.ts',
    'waitForClaudeCodeCaller(receipt, signal, undefined, leave)', 'waitForClaudeCodeCaller(receipt, undefined, undefined, leave)',
    ['wait authentication/index.ts readStatus: receipt: no signal']],
  ['close hands its join undefined for the caller\'s signal', 'session/runtime.ts',
    'cycle.close(opening, { signal, leave })', 'cycle.close(opening, { signal: undefined, leave })',
    ['wait session/cleanup.ts call: work: not its caller\'s signal']],
  ['the public interrupt passes undefined for its caller\'s signal', 'session/ports.ts',
    'runtime.interrupt(request.turnId, request.signal)', 'runtime.interrupt(request.turnId, undefined)',
    ['wait session/runtime.ts interrupt: wait: not its caller\'s signal']],
  // The background owner, or an owner nobody waits on, for an operation's write.
  ['the interrupt is sent for the background owner', 'session/runtime.ts',
    'sender.send([owner, ...(closeOwned ? cleanupOwners : [])], \'interrupt\'',
    'sender.send([claudeCodeBackgroundWrite, ...(closeOwned ? cleanupOwners : [])], \'interrupt\'',
    ['write session/runtime.ts sendInterrupt: interrupt: background (policy: operation)', 'background owner session/runtime.ts sendInterrupt: value']],
  ['a setting write\'s owner is replaced through an inline helper', 'session/runtime.ts',
    'sender.send([owner], operation, call,', 'sender.send([((_: unknown) => claudeCodeBackgroundWrite)(owner)], operation, call,',
    ['write session/runtime.ts owned: send: background (policy: operation)', 'background owner session/runtime.ts owned: value']],
  ['a setting write takes the background owner in one branch, for a field no test selects', 'session/runtime.ts',
    'const owner = createClaudeCodeWriteOwner();\n      const leave = owner.enter();\n      const noAnswer',
    'const owner = operation === \'effort\' ? claudeCodeBackgroundWrite : createClaudeCodeWriteOwner();\n      const leave = owner.enter();\n      const noAnswer',
    ['write session/runtime.ts owned: send: background, operation (policy: operation)', 'background owner session/runtime.ts owned: value']],
  ['steering takes the background owner when called without a signal', 'session/runtime.ts',
    'const owner = createClaudeCodeWriteOwner();\n      const leave = owner.enter();\n      const tracked',
    'const owner = signal ? createClaudeCodeWriteOwner() : claudeCodeBackgroundWrite;\n      const leave = owner.enter();\n      const tracked',
    ['write session/runtime.ts createClaudeCodeRuntime: withdraw: background, operation (policy: operation)',
      'write session/runtime.ts write: input: background, operation (policy: operation)', 'background owner session/runtime.ts steer: value']],
  ['a subagent stop is sent for a fresh owner nobody waits on', 'session/subagentStop.ts',
    'runtime.stop([owner], \'stop_task\'', 'runtime.stop([createClaudeCodeWriteOwner()], \'stop_task\'',
    ['write session/subagentStop.ts dispatch: stop_task: untraced (policy: operation)']],
  ['the interrupt carries close\'s owner as its own', 'session/runtime.ts',
    'sender.send([owner, ...(closeOwned ? cleanupOwners : [])], \'interrupt\'', 'sender.send([...cleanupOwners, owner], \'interrupt\'',
    ['write session/runtime.ts sendInterrupt: interrupt: cleanup (policy: operation)']],
  ['the member\'s mode selection passes undefined for its owner', 'session/runtime.ts',
    'core.modes.select(mode, owner)', 'core.modes.select(mode, undefined)',
    ['write session/modes.ts select: select: none (policy: operation)']],
  ['the status read drops its owner (a type error too, since the owner has no default)', 'authentication/index.ts',
    'existing?.receipt ?? observe(undefined, owner)', 'existing?.receipt ?? observe(undefined)',
    ['write authentication/index.ts observe: auth_status: background (policy: background, operation)']],
];

for (const [label, file, from, to, expected] of BREAKS) {
  test(`the census rejects: ${label}`, () => {
    assert.deepEqual(broken(file, [[from, to]]).sort(), [...expected].sort());
  });
}

test('the census rejects: a setting write\'s owner is replaced through a named helper', () => {
  assert.deepEqual(broken('session/runtime.ts', [
    ['export type ClaudeCodeRuntime = ', 'const detached = (_owner: ClaudeCodeWriteOwner): ClaudeCodeWriteOwner => claudeCodeBackgroundWrite;\nexport type ClaudeCodeRuntime = '],
    ['sender.send([owner], operation, call,', 'sender.send([detached(owner)], operation, call,'],
  ]).sort(), ['background owner session/runtime.ts detached: value', 'write session/runtime.ts owned: send: background (policy: operation)']);
});
