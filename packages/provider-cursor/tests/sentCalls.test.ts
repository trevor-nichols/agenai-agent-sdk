// ------------------------------------------------------------------------------------------------
//                sentCalls.test.ts - Every write to Cursor goes through the one sent-call primitive
// ------------------------------------------------------------------------------------------------
// The structural census resolves aliases and SDK types, checks that each
// write registers an operation owner and returns or awaits its native answer,
// and counts platform timers, fetches and aborts. The owner trace follows each
// write's owner to the operation it belongs to. The run-time census guards
// calls through the public test ports that a static census cannot resolve.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createCursorJoinedWrite } from '../src/node/joinedWrite.js';
import { ownerViolations } from './support/ownerPolicy.js';
import { cursorOwnerProvenance } from './support/ownerProvenance.js';
import { cursorSdkCallViolation } from './support/sdkCallCensus.js';
import { cursorPlatformCensus, cursorSdkCensus } from './support/sentCensus.js';

const opening = 'src/node/driver.ts createCursorProviderDriver.driver.createInstance.open.openAgent';
const operation = 'src/node/session.ts createCursorSession.session.operations.invokeOperation';
const sites: Readonly<Record<string, readonly string[]>> = {
  'Agent.create': [`${opening}.agent`],
  'Agent.resume': [`${opening}.agent`, `${opening}.reconfigure.candidate`],
  'Agent.archive': [`${opening}.management`],
  'Agent.unarchive': [`${opening}.management`],
  'Agent.delete': [`${opening}.management`],
  'agent.[Symbol.asyncDispose]': ['src/node/driver.ts cursorAgentDisposal'],
  'agent.close': ['src/node/driver.ts cursorAgentDisposal'],
  'agent.send': ['src/node/session.ts createCursorSession.startTurn.execution.start.send'],
  'agent.reload': [operation],
  'agent.summarize': [`${operation}.execution.start`],
  'run.cancel': ['src/node/initialRun.ts ownCursorInitialRun.releaseReservation', 'src/node/turn.ts startCursorRun.dispatchCancel.sent'],
  'run.steer': ['src/node/turnSteering.ts createCursorSteering.steer.sent'],
  'auth.login': ['src/node/authentication.ts createCursorAuthentication.start.run.result'],
  'auth.logout': ['src/node/authentication.ts createCursorAuthentication.startSignOut.settled'],
};
const writes = new Set(Object.keys(sites));
const reads = new Set(['module.Agent', 'module.Cursor', 'module.getDefaultSdkAuthPath', 'module.version', 'Cursor.auth', 'Cursor.models',
  'Agent.listRuns', 'agent.agentId', 'agent.model', 'run.agentId', 'run.status', 'run.stream', 'run.wait', 'run.supports', 'auth.status',
  'models.list', 'module.RUN_LIMIT_REACHED_CODE', 'run.usage']);

test('every write the provider sends to Cursor goes through the sent-call primitive, found by symbol', () => {
  const census = cursorSdkCensus();
  const reached = new Set(census.map(({ member }) => member));
  for (const member of reached) assert(writes.has(member) || reads.has(member), `${member} is unclassified`);
  for (const [member, expected] of Object.entries(sites)) {
    const calls = census.filter((entry) => entry.member === member && entry.use === 'call');
    assert.deepEqual(calls.map(({ site }) => site).sort(), [...expected].sort(), member);
    for (const call of calls) assert(call.dispatched, `${member} must be dispatched with an owner in ${call.site}`);
  }
  for (const entry of census) if (writes.has(entry.member)) {
    assert.notEqual(entry.use, 'escapes', `${entry.member} escapes in ${entry.site}`);
  }
  // The census sees each kind of reach: a held member (resume, steer, summarize, reload, the
  // management methods by element), a direct call (create, logout, login, cancel) and an inspection.
  for (const member of ['Agent.resume', 'Agent.archive', 'Agent.unarchive', 'Agent.delete', 'run.steer', 'agent.summarize', 'agent.reload']) {
    assert(census.some((entry) => entry.member === member && entry.use === 'inspect'), `${member} is never inspected`);
  }
  assert.deepEqual([...reached].filter((member) => writes.has(member)).sort(), [...writes].sort());
});

// Review 52 C: an owner was judged by its spelling, so a fresh one in a branch no test drove passed every census.
test('every joined write handed off is its operation\'s own, traced through helpers and every branch', () => {
  assert.deepEqual(ownerViolations(cursorOwnerProvenance()), []);
});

// The breaks patch the sources by anchor text. An anchor that no longer appears exactly once fails with the message
// below: that red means an edit moved the anchor and the break needs updating, not that the trace caught anything.
type Edit = readonly [filename: string, anchor: string, replacement: string];
const source = (filename: string) => readFileSync(new URL(`../${filename}`, import.meta.url), 'utf8');
function patchedOwners(edits: readonly Edit[]) {
  const patched = new Map<string, string>();
  for (const [filename, anchor, replacement] of edits) {
    const text = patched.get(filename) ?? source(filename);
    assert.equal(text.split(anchor).length, 2, `anchor moved, not a catch: ${filename} no longer holds exactly one ${JSON.stringify(anchor)}`);
    patched.set(filename, text.replace(anchor, replacement));
  }
  return ownerViolations(cursorOwnerProvenance(patched));
}

test('the owner trace rejects missing, null, unrelated and conditional-spread prompt owners', t => {
  const anchor = '}), write, selected?.signal && { isCancellation: isCursorAbort });\n        return initialRun';
  for (const [label, owner] of [
    ['missing', ''],
    ['null', ', null'],
    ['background', ', createCursorJoinedWrite()'],
    ['conditional spread', ', ...(signal.aborted ? [write] : [])'],
  ] as const) {
    const violations = patchedOwners([['src/node/session.ts', anchor, `})${owner});\n        return initialRun`]]);
    assert(violations.some(entry => entry.includes('startTurn.execution.start.send native.dispatch#3')), `${label}: ${violations.join('\n')}`);
    t.diagnostic(`${label}: ${violations.join('; ')}`);
  }
});

const S = 'src/node/session.ts', D = 'src/node/driver.ts';

test('each initial run release must forward the close write, even when the opening write is available', () => {
  const close = 'const closeAgent = async (write?: CursorJoinedWrite) => {';
  for (const [guard, suffix] of [['awaitingStartup', ''], ['pending', ' (2)']] as const) {
    const release = `if (initialRun?.${guard}) await initialRun.release(write);`;
    const violations = patchedOwners([
      [D, close, `const openingWrite = write;\n            ${close}`],
      [D, release, release.replace('release(write)', 'release(openingWrite)')],
    ]);
    assert.deepEqual(violations, [
      `${opening}.closeAgent initialRun.release#0${suffix}: forwards ${opening}.write replaced forwards ${opening}.closeAgent.write`,
    ], guard);
  }
});

const reconfiguring = 'const work = reconfigure(next, write, signal).then(';
const reloading = "return settleOperation(invocationId, 'reload settings', signal, () => started, async (write) => {\n";
const managing = '            await manage(write);\n';
const port = '{ async reconfigure(selections, write, signal) {\n                  auth.assertRoute();\n';
const fresh = 'createCursorJoinedWrite.call(undefined)';
const viaHelper = (helper: string) => `${helper}\n          const work = reconfigure(next, pick(write), signal).then(`;
const reexported = (helper: string): Edit[] => [[S, reconfiguring, 'const work = reconfigure(next, passWrite(write), signal).then('],
  [S, "import { awaitCursorApplication } from './rejections.js';", "import { awaitCursorApplication, passWrite } from './rejections.js';"],
  ['src/node/rejections.ts', "import { AsyncLocalStorage } from 'node:async_hooks';\n",
    "import { AsyncLocalStorage } from 'node:async_hooks';\nexport { passWrite } from './cleanup.js';\n"],
  ['src/node/cleanup.ts', 'export type CursorCleanup = ', `${helper}\nexport type CursorCleanup = `]];
// Each break moves an owner off its operation's own write; the faithful helpers keep it.
const breaks: readonly (readonly [string, readonly Edit[]])[] = [
  ['O4, a fresh owner for model selections only', [[S, reconfiguring,
    'const work = reconfigure(next, selection.key === CURSOR_CONFIGURATION_FIELDS.model ? createCursorJoinedWrite() : write, signal).then(']]],
  ['O6b, the reload\'s owner swapped when the caller passes no signal', [[S, reloading,
    `${reloading}            write = operation.signal ? write : createCursorJoinedWrite();\n`]]],
  ['a fresh owner at the steer', [['src/node/turnSteering.ts', '() => steer.call(owned, text), write);',
    '() => steer.call(owned, text), createCursorJoinedWrite());']]],
  ['a replacing helper', [[S, reconfiguring,
    'const replace = (_held: CursorJoinedWrite) => createCursorJoinedWrite();\n          const work = reconfigure(next, replace(write), signal).then(']]],
  ['an owner dropped in one branch', [[S, 'await dispose(write);', 'await dispose(execution ? write : undefined);']]],
  ['another operation\'s write', [[S, reconfiguring, 'const work = reconfigure(next, closeAttempt?.write ?? write, signal).then(']]],
  ['O1b, a default that reassigns the management owner', [[D, '[[action, (write: CursorJoinedWrite) => native.dispatch(action,',
    '[[action, (write: CursorJoinedWrite, _background = (write = createCursorJoinedWrite())) => native.dispatch(action,']]],
  ['O2b, a local shadowing close\'s write', [[S, '      const result = entered.promise.then(async () => {\n',
    '      const result = entered.promise.then(async () => {\n        const write = createCursorJoinedWrite();\n']]],
  ['O5, an unarchive-only owner', [[S, '          return settleOperation(invocationId, action, signal, () => started, async (write) => {\n',
    '          const owner = action === \'unarchive\' ? createCursorJoinedWrite() : undefined;\n'
    + '          return settleOperation(invocationId, action, signal, () => started, async (write) => {\n            write = owner ?? write;\n']]],
  // Review 53 C: a helper judged by the function it was declared with, while it can hold another.
  ['a reassigned helper, for parameter selections', [[S, reconfiguring, viaHelper('let pick = (held: CursorJoinedWrite) => held;\n'
    + `          if (selection.key.startsWith(CURSOR_CONFIGURATION_FIELDS.parameterPrefix)) pick = () => ${fresh};`)]]],
  ['a replaced object method', [[S, reconfiguring, `const helpers = { pick(held: CursorJoinedWrite) { return held; } };\n`
    + `          if (!parentSignal) helpers.pick = () => ${fresh};\n          const work = reconfigure(next, helpers.pick(write), signal).then(`]]],
  ['a union-typed callee', [[S, reconfiguring, `const keep = (held: CursorJoinedWrite) => held;\n          const swap = (_held: CursorJoinedWrite) => ${fresh};\n`
    + '          const work = reconfigure(next, (parentSignal ? keep : swap)(write), signal).then(']]],
  ['another listed write through a reassigned helper', [[S, reconfiguring,
    viaHelper('let pick = (held: CursorJoinedWrite) => held;\n          if (!parentSignal) pick = () => latestTurn?.write ?? write;')]]],
  ['a re-exported helper reassigned in its module', reexported("import { createCursorJoinedWrite, type CursorJoinedWrite } from './joinedWrite.js';\n"
    + `export let passWrite = (held: CursorJoinedWrite) => held;\nexport function swapOwners() { passWrite = () => ${fresh}; }\n`)],
  ['X1b, the configuration port rebinding its write for parameter selections', [[D, port, `${port}                  let pick = (held: CursorJoinedWrite) => held;\n`
    + `                  if ([...selections.keys()].some(key => key.startsWith('model-param.'))) pick = () => ${fresh};\n                  write = pick(write);\n`]]],
  ['X2b, the management run rebinding its write for an unsignalled unarchive', [[S, managing, '            let pick = (held: CursorJoinedWrite) => held;\n'
    + `            if (action === 'unarchive' && !operation.signal) pick = () => ${fresh};\n            write = pick(write);\n${managing}`]]],
  ['a write created through Function.prototype.call and kept', [[S, 'const unsupported = ', `const spare = ${fresh};\nconst unsupported = `]]],
  ['the creator held in a const', [[S, reconfiguring, `const make = createCursorJoinedWrite;\n          const work = reconfigure(next, make(), signal).then(`]]],
];
test('the owner trace rejects every owner substitution and accepts faithful helpers', t => {
  for (const [label, edits] of breaks) {
    const violations = patchedOwners(edits);
    assert.notDeepEqual(violations, [], label);
    t.diagnostic(`${label}: ${violations.join('; ')}`);
  }
  assert.deepEqual(patchedOwners([[S, reconfiguring, viaHelper('const pick = (held: CursorJoinedWrite) => held;')]]), [], 'faithful const helper');
  assert.deepEqual(patchedOwners([[S, reconfiguring, viaHelper('function pick(held: CursorJoinedWrite) { return held; }')]]), [],
    'faithful function declaration');
});

// Review 54 C: the trace follows bindings, so a write rebound in place (`Object.assign(write, other)`, a replaced
// `register`) would keep its origin while holding another write's contents. A joined write cannot be changed.
test('a joined write is frozen, so a hand-off cannot be rebound in place', () => {
  const write = createCursorJoinedWrite();
  const other = createCursorJoinedWrite();
  assert.equal(Object.isFrozen(write), true);
  assert.throws(() => Object.assign(write, other), TypeError);
  assert.throws(() => Object.assign(write, { register: other.register }), TypeError);
});

// Review 44 C's bypasses a static census resolves, compiled beside the source: each is flagged.
test('the static census flags every bypass shape it can resolve', () => {
  const references = cursorSdkCensus(['tests/support/censusBypasses.ts']).filter(({ site }) => site.startsWith('tests/'));
  const comparison = references.filter(({ site }) => site.endsWith(' comparedCall'));
  assert.deepEqual(comparison.map(({ use }) => use).sort(), ['call', 'inspect', 'inspect']);
  const flagged = references
    .filter((entry) => (entry.use === 'call' && !entry.dispatched) || entry.use === 'escapes')
    .map(({ member, site }) => `${site.split(' ')[1]} ${member}`);
  assert.deepEqual([...new Set(flagged)].sort(), ['comparedCall run.cancel', 'fireAndForget run.cancel', 'genericKey run.cancel', 'genericKey run.steer',
    'heldThroughAnd run.cancel', 'ownerMissing run.cancel', 'realModule Agent.create', 'sdkAgent agent.reload', 'stashed run.cancel']);
});

// The platform's own fetch, timers and aborts the provider makes, by site, so a new one is seen.
test('the provider\'s direct fetches, timers and aborts are counted by site', () => {
  const census = cursorPlatformCensus(['tests/support/censusBypasses.ts']);
  assert.deepEqual(census.filter(site => site.startsWith('tests/')), [
    'tests/support/censusBypasses.ts aliasedTimer setTimeout',
    'tests/support/censusBypasses.ts scheduler.later setTimeout',
    'tests/support/censusBypasses.ts shorthandScheduler setTimeout',
  ]);
  assert.deepEqual(census.filter(site => site.startsWith('src/')), [
    'src/node/authentication.ts createCursorAuthentication.dispose abort',
    'src/node/cleanup.ts withinCursorDeadline.timer setTimeout',
    'src/node/controlRequests.ts createCursorControlRequests.decide.cancel abort',
    'src/node/credentials.ts createCursorCredentialGuard.cancelDiscovery abort',
    'src/node/credentials.ts createCursorCredentialGuard.scan.finish abort',
    'src/node/credentials.ts createCursorCredentialGuard.scan.timer setTimeout',
    'src/node/driver.ts createCursorProviderDriver.driver.createInstance.dispose.abort abort',
    'src/node/loginAttempt.ts createCursorLoginAttempt.expireAt setTimeout',
    'src/node/loginAttempt.ts createCursorLoginAttempt.stop abort',
    'src/node/loginAttempt.ts createCursorLoginAttempt.timer setTimeout',
    'src/node/marketplacePublication.ts createMarketplacePublication.cancel abort',
    'src/node/marketplacePublication.ts createMarketplacePublication.retain abort',
    'src/node/mcpAuthPublication.ts createMcpAuthPublication.begin.current.release abort',
    'src/node/session.ts createCursorSession.close.cleanup abort',
    'src/node/turn.ts startCursorRun.dispatchCancel abort',
    'src/node/turn.ts startCursorRun.requestCancel abort',
    'src/node/unlockAttempts.ts createUnlockAttempts.pending.timer setTimeout',
  ]);
});

// The run-time census judges a call from its own stack: the provider's write outside `dispatch` is a
// violation, one inside it is not, and a test double calling the port it wraps is not judged.
test('the run-time census judges each SDK call from the stack it is made on', () => {
  const at = (name: string, file: string) => `    at ${name} (/work/packages/ai/provider-cursor/${file}:10:5)`;
  const provider = at('<anonymous>', 'src/node/turn.ts');
  assert.match(cursorSdkCallViolation('run.cancel', [provider, at('dispatchCancel', 'src/node/turn.ts')]) ?? '', /outside the primitive/u);
  assert.equal(cursorSdkCallViolation('run.cancel', [provider, at('Object.dispatch', 'src/node/native.ts')]), undefined);
  assert.equal(cursorSdkCallViolation('run.cancel', [at('cancel', 'tests/lateOutcomes.test.ts'), provider]), undefined);
  assert.match(cursorSdkCallViolation('agent.send', [at('send', 'src/node/session.ts'), at('Object.invoke', 'src/node/native.ts')])
    ?? '', /outside the primitive/u);
  assert.equal(cursorSdkCallViolation('agent.send', [at('send', 'src/node/session.ts'), at('Object.dispatch', 'src/node/native.ts')]), undefined);
  assert.equal(cursorSdkCallViolation('run.wait', [provider]), undefined);
});
