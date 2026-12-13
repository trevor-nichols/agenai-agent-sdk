// ------------------------------------------------------------------------------------------------
//                writeCensus.test.ts - Reviews 33 A and 34 A (item 7): no public entry sends a write outside the transport's one primitive, by symbol
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeSymbolCensus, openCodeWriteCalls, type CensusSite } from './support/symbolCensus.js';

/**
 * Every write has the operation's owner at its call site. Authentication uses the same transport observer:
 * the sign-in iterator owns the OAuth start, and cancellation and sign-out use a joined observer.
 */
const CENSUS: Readonly<Record<string, string>> = {
  'src/node/authentication/oauthAttempt.ts integration.connect.oauth': 'authentication: a sign-in',
  'src/node/authentication/oauthAttempt.ts integration.oauth.cancel': 'authentication: a sign-in withdrawn',
  'src/node/authentication/signOut.ts credential.remove': 'authentication: a sign-out',
  'src/node/requests/reply.ts permission.reply': 'a turn request resolution, a turn or cleanup',
  'src/node/requests/reply.ts form.reply': 'a turn request resolution, a turn or cleanup',
  'src/node/requests/reply.ts form.cancel': 'a turn request resolution, a turn or cleanup',
  'src/node/revert.ts session.revert.stage': 'operations: revert',
  'src/node/revert.ts session.revert.commit': 'operations: keep a revert',
  'src/node/revert.ts session.revert.clear': 'operations: undo a revert',
  'src/node/sessionBinding.ts request.operation': 'createSession and branchSession',
  'src/node/sessionBinding.ts session.update': 'an opening marking its session',
  'src/node/settingOwnership.ts OPERATIONS[input.setting]': 'a configuration selection, turn or cleanup',
  'src/node/teardown.ts session.inbox.cancel': 'a turn, steer, compaction or cleanup pass',
  'src/node/teardown.ts session.interrupt': 'a turn, collaboration stop, compaction, close or disposal',
  'src/node/promptSubmission.ts compact ? \'session.compact\' : \'session.prompt\'': 'startTurn, steer or compact-session',
};

/**
 * Every owner origin, of a write or of a joined write's participant, that is not an operation's own callers, by where it
 * arises (`support/valueOrigins.ts`). The background owner comes only from the runtime's own steps (settling released
 * connections before a start, a failed server's release, a stopped server's obligation), and reaches only a joined
 * close's participants, never a write: through the dispatch, and through `joinedBy`, the dispatch's join for a joiner
 * that is close's or disposal's teardown. One owner stays untraced: a cleanup pass's, which the runtime holds in a set
 * until a server starts. Any other background, untraced or absent origin fails, a standard-library value included.
 */
const BACKGROUND_STEPS = [
  'background at src/node/materializationRuntime.ts createOpenCodeMaterializationRuntime.ensureStarted.attempt',
  'background at src/node/materializationRuntime.ts createOpenCodeMaterializationRuntime.start',
  'background at src/node/materializationRuntime.ts createOpenCodeMaterializationRuntime.start.discharge',
];
const DEPARTURES: Readonly<Record<string, readonly string[]>> = {
  'src/node/joinedCalls.ts createOpenCodeControlDispatch': BACKGROUND_STEPS,
  'src/node/joinedCalls.ts joinedBy': BACKGROUND_STEPS,
  'src/node/teardown.ts session.inbox.cancel': ['untraced at src/node/materializationRuntime.ts createOpenCodeMaterializationRuntime.start'],
};
const departing = (sites: readonly CensusSite[]) => sites.filter(({ departures }) => departures?.length)
  .reduce<Record<string, readonly string[]>>((found, site) => {
    const key = site.kind === 'request' ? `${site.file} ${site.operation}` : site.operation!;
    return { ...found, [key]: [...new Set([...found[key] ?? [], ...site.departures!])].sort() };
  }, {});

/** The wrappers that hand a caller's request on to the primitive, unchanged but for its ledgers (`...request`), by file. */
const FORWARDS: Readonly<Record<string, number>> = { 'src/node/readBudget.ts': 1, 'src/node/sessionOwner.ts': 2, 'src/node/closeReach.ts': 1 };
/** The platform's `fetch`, by file: the transport's exchange and event stream, and the account quota's own route to OpenCode Go. */
const FETCHES: Readonly<Record<string, number>> = { 'src/node/transport/client.ts': 2, 'src/node/accountQuota/control.ts': 1 };
const byFile = (files: readonly string[]) => files.reduce<Record<string, number>>((counts, file) => ({ ...counts, [file]: (counts[file] ?? 0) + 1 }), {});

// The census resolves every call by TypeScript's checker (`support/symbolCensus.ts`): an alias, a re-export or a
// `Pick` of the client is the same primitive, and a direct `fetch`, however named, is the platform's.
test('every write the provider sends is the primitive\'s own call, in the census, carrying its caller as the census says, its promise held', () => {
  const sites = openCodeSymbolCensus();
  const writes = openCodeWriteCalls(sites);
  const found = writes.map(({ file, operation }) => `${file} ${operation}`);
  assert.deepEqual([...found].sort(), Object.keys(CENSUS).sort(), 'a write site the census does not name, or one it names that is gone');
  const departures = writes.flatMap(({ file, operation, carries = [], discarded, nullableOwner }) => {
    const key = `${file} ${operation}`;
    const owner = carries.includes('owner') && !nullableOwner;
    return [...owner ? [] : [`${key}: owner absent or nullable (${CENSUS[key]})`], ...discarded ? [`${key}: its promise dropped`] : []];
  });
  assert.deepEqual([...departures, ...sites.filter(({ kind }) => kind === 'wrong-owner')], []);
  assert.deepEqual(departing(sites), DEPARTURES, 'an owner that is not its operation\'s own callers');
  const withdrawals = writes.filter(({ operation }) => operation === 'session.inbox.cancel')
    .map(({ method, carries }) => ({ method, carries: [...(carries ?? [])].sort() }));
  // Only this DELETE's own settlement can resolve its write. Inbox evidence may release the obligation separately.
  assert.deepEqual(withdrawals, [{ method: 'DELETE', carries: ['exchanged', 'owner', 'signal'] }]);
  assert.deepEqual({
    forwards: byFile(sites.filter((site) => site.kind === 'request' && site.method === 'forward').map(({ file }) => file)),
    fetches: byFile(sites.filter((site) => site.kind === 'fetch').map(({ file }) => file)),
    modules: sites.filter((site) => site.kind === 'harness-module').map(({ file, line }) => `${file}:${line}`),
    unresolved: sites.filter((site) => site.kind === 'unresolved').map(({ file, line }) => `${file}:${line}`),
  }, { forwards: FORWARDS, fetches: FETCHES, modules: [], unresolved: [] });
});

test('the declaration-derived public graph guards caller waits and application callbacks', () => {
  const sites = openCodeSymbolCensus();
  const uncovered = sites.filter(({ kind }) => kind === 'unguarded-callback' || kind === 'unguarded-await' || kind === 'unowned-signal');
  assert.deepEqual(uncovered.map(({ kind, file, line, operation }) => `${kind} ${file}:${line} from ${operation}`), []);
});

function replaceOnce(source: string, before: string, after: string): string {
  assert.equal(source.split(before).length, 2, 'the deliberate break has one source location');
  return source.replace(before, after);
}

test('the public wait census detects an absent signal and indirect application callbacks', () => {
  const replacements = new Map<string, (source: string) => string>([
    ['src/node/driver.ts', (source) => replaceOnce(source,
      'return openCodeCallerWait(Promise.resolve(read()), signal);',
      'const wait = openCodeCallerWait; return wait(Promise.resolve(read()));')],
    ['src/node/nativeProcess.ts', (source) => replaceOnce(source,
      "void observeOpenCodeApplication(() => stderr(Buffer.from(text, 'utf8')), input.onApplicationFailure);", [
        "const chunk = Buffer.from(text, 'utf8');",
        'stderr.call(undefined, chunk);',
        'stderr.apply(undefined, [chunk]);',
        'Reflect.apply(stderr, undefined, [chunk]);',
        'const reflect = Reflect.apply;',
        'reflect(stderr, undefined, [chunk]);',
        'const saved: (value: Buffer) => void = stderr;',
        'saved(chunk);',
        'const bound = stderr.bind(undefined);',
        'bound(chunk);',
      ].join('\n'))],
    ['src/node/index.ts', (source) => "import { openCodeCallerWait } from './joinedCalls.js';\n" + source + [
      '',
      'class ExtraReads {',
      '  async reviewRead() { await new Promise<void>(() => undefined); }',
      '  callRead(work: Promise<void>) { return openCodeCallerWait.call(undefined, work); }',
      '  applyRead(work: Promise<void>) { return openCodeCallerWait.apply(undefined, [work]); }',
      '  reflectRead(work: Promise<void>) {',
      '    const invoke = Reflect.apply;',
      '    const pending = invoke(openCodeCallerWait, undefined, [work]);',
      '    return pending;',
      '  }',
      '  guardedReflectRead(work: Promise<void>, signal?: AbortSignal) {',
      '    return Reflect.apply(openCodeCallerWait, undefined, [work, signal]);',
      '  }',
      '}',
      'export function reviewReads() { return new ExtraReads(); }',
      '',
    ].join('\n')],
  ]);
  const sites = openCodeSymbolCensus(undefined, replacements);
  assert.deepEqual(sites.filter(({ kind, file }) => kind === 'unguarded-callback' && file === 'src/node/nativeProcess.ts')
    .map(({ operation }) => operation), ['call', 'apply', 'apply', 'reflect', 'saved', 'bound']);
  assert.ok(sites.some(({ kind, file }) => kind === 'unguarded-await' && file === 'src/node/driver.ts'));
  assert.deepEqual(sites.filter(({ kind, file }) => kind === 'unguarded-await' && file === 'src/node/index.ts')
    .map(({ operation }) => operation?.split('.').at(-1)).sort(), ['applyRead', 'callRead', 'reflectRead', 'reviewRead']);
});

const BACKGROUND_IMPORT = "import { openCodeBackgroundWrites } from './joinedCalls.js';\n";
const PROMPT = "src/node/promptSubmission.ts compact ? 'session.compact' : 'session.prompt'";
const reaches = (kind: string, file: string, entry = '') => (sites: readonly CensusSite[]) =>
  sites.some((site) => site.kind === kind && site.file === file && (site.operation ?? '').endsWith(entry));
const backgroundPrompt = (sites: readonly CensusSite[]) =>
  openCodeWriteCalls(sites).some(({ file, operation, background }) => `${file} ${operation}` === PROMPT && background);
const REPLY = 'src/node/requests/reply.ts permission.reply';
const SETTING = 'src/node/settingOwnership.ts OPERATIONS[input.setting]';
const DISPATCH = 'src/node/joinedCalls.ts createOpenCodeControlDispatch';
const departs = (key: string, origin: string) => (sites: readonly CensusSite[]) =>
  departing(sites)[key]?.some((departure) => departure.startsWith(origin)) === true;

/**
 * Review 45 A's mutations and the same substitutions elsewhere. Each keeps a signal or owner of the right type, so only
 * where the value comes from shows the break: a wait or join under another lifetime, none, or another operation's, and a
 * public prompt sent for the background owner, chosen in a helper, a branch or the prompt's own caller.
 */
const BREAKS: readonly Readonly<{ name: string; files: Readonly<Record<string, (source: string) => string>>; rejected: (sites: readonly CensusSite[]) => boolean }>[] = [
  { name: 'a catalog read waiting on the instance lifetime', rejected: reaches('unguarded-await', 'src/node/driver.ts', 'configuration.listConfiguration'),
    files: { 'src/node/driver.ts': (source) => replaceOnce(source, 'listConfiguration: (input?: AgentInstanceReadInput) => readWithin(input?.signal,',
      'listConfiguration: (input?: AgentInstanceReadInput) => readWithin(lifetime.signal,') } },
  { name: 'a joined sign-out receipt without its caller\'s signal', rejected: reaches('unowned-signal', 'src/node/authentication/authStore.ts', 'join'),
    files: { 'src/node/authentication/authStore.ts': (source) => replaceOnce(source, 'callers.join(work, () => ACCEPTED, signal,', 'callers.join(work, () => ACCEPTED, undefined,') } },
  { name: 'a request answer waiting on its turn\'s signal', rejected: reaches('unguarded-await', 'src/node/providerSession.ts', 'startTurn().resolveRequest'),
    files: { 'src/node/providerSession.ts': (source) => replaceOnce(source,
      "const caller = 'callerSignal' in request ? request.callerSignal ?? undefined : request.signal;", 'const caller = turnInput.signal;') } },
  { name: 'an operation\'s departure registered under the session\'s close', rejected: reaches('unowned-signal', 'src/node/providerSession.ts', 'wait'),
    files: { 'src/node/providerSession.ts': (source) => replaceOnce(source, 'const leave = callers.wait(operation.signal);', 'const leave = callers.wait(owner.closing);') } },
  { name: 'a joined steer waiting on the session\'s close', rejected: reaches('unowned-signal', 'src/node/joinedCalls.ts', 'join'),
    files: { 'src/node/collaborationControl.ts': (source) => replaceOnce(source, '}, { signal: reservation.signal, onAbort:', '}, { signal: owner.closing, onAbort:') } },
  { name: 'a prompt write given the background owner directly', rejected: backgroundPrompt,
    files: { 'src/node/promptSubmission.ts': (source) => BACKGROUND_IMPORT + replaceOnce(source, 'owner: input.owner });', 'owner: openCodeBackgroundWrites });') } },
  { name: 'a prompt write given the background owner through its helper', rejected: backgroundPrompt,
    files: { 'src/node/promptSubmission.ts': (source) => BACKGROUND_IMPORT + replaceOnce(source, 'return writeOpenCodePrompt(input, accept,',
      "return writeOpenCodePrompt(input.purpose === 'compaction' ? input : { ...input, owner: openCodeBackgroundWrites }, accept,") } },
  { name: 'a prompt write choosing the background owner in one branch', rejected: backgroundPrompt,
    files: { 'src/node/promptSubmission.ts': (source) => BACKGROUND_IMPORT + replaceOnce(source, 'owner: input.owner });',
      'owner: compact ? input.owner : openCodeBackgroundWrites });') } },
  { name: 'a compaction submitting its prompt for the background owner', rejected: backgroundPrompt,
    files: { 'src/node/compaction.ts': (source) => BACKGROUND_IMPORT + replaceOnce(source, "purpose: 'compaction', owner: input.owner,",
      "purpose: 'compaction', owner: openCodeBackgroundWrites,") } },
  // Review 46 A's O2, O3, O10c and O4, and the same substitutions through an array, an object member, a closure and a helper's default.
  { name: 'a request answer that drops its caller, as O2', rejected: departs(REPLY, 'absent at src/node/providerSession.ts'),
    files: { 'src/node/providerSession.ts': (source) => replaceOnce(source, 'owner.authorize(control); }, callers));', 'owner.authorize(control); }));') } },
  { name: 'a request answer whose owner a closure returns', rejected: departs(REPLY, 'background at src/node/providerSession.ts'),
    files: { 'src/node/providerSession.ts': (source) => BACKGROUND_IMPORT + replaceOnce(source, 'owner.authorize(control); }, callers));',
      'owner.authorize(control); }, (() => openCodeBackgroundWrites)()));') } },
  { name: 'a selection choosing the background owner in one branch, as O3', rejected: departs(SETTING, 'background at src/node/configurationPort.ts'),
    files: { 'src/node/configurationPort.ts': (source) => BACKGROUND_IMPORT + replaceOnce(source, 'effective: read, signal: reservation.signal, owner: callers,',
      'effective: read, signal: reservation.signal, owner: selection.signal ? openCodeBackgroundWrites : callers,') } },
  { name: 'a revert owner read from a map, as O10c', rejected: departs('src/node/revert.ts session.revert.commit', 'untraced at src/node/revert.ts'),
    files: { 'src/node/revert.ts': (source) => BACKGROUND_IMPORT + replaceOnce(source, 'const { invocation, owner, signal } = input;',
      'const { invocation, signal } = input;\n  const owner = new Map([[0, openCodeBackgroundWrites]]).get(0) ?? input.owner;') } },
  { name: 'a revert owner read from an object member', rejected: departs('src/node/revert.ts session.revert.clear', 'background at src/node/revert.ts'),
    files: { 'src/node/revert.ts': (source) => BACKGROUND_IMPORT + replaceOnce(source, 'const { invocation, owner, signal } = input;',
      'const { invocation, signal } = input;\n  const owner = { held: openCodeBackgroundWrites }.held;') } },
  { name: 'a prompt owner read from an array', rejected: departs(PROMPT, 'background at src/node/promptSubmission.ts'),
    files: { 'src/node/promptSubmission.ts': (source) => BACKGROUND_IMPORT + replaceOnce(source, 'owner: input.owner });',
      'owner: [openCodeBackgroundWrites, input.owner][0]! });') } },
  { name: 'compaction\'s pressured withdrawal for the background owner, as O4', rejected: departs('src/node/teardown.ts session.inbox.cancel', 'background at src/node/compaction.ts'),
    files: { 'src/node/compaction.ts': (source) => BACKGROUND_IMPORT + replaceOnce(source, 'materialization.inbox.cancel(pressuredInbox, input.owner)',
      'materialization.inbox.cancel(pressuredInbox, openCodeBackgroundWrites)') } },
  { name: 'compaction\'s pressured interrupt joined for the background owner, as O4', rejected: departs(DISPATCH, 'background at src/node/compaction.ts'),
    files: { 'src/node/compaction.ts': (source) => BACKGROUND_IMPORT + replaceOnce(source, 'epoch: entry.state.epoch, owner: input.owner });',
      'epoch: entry.state.epoch, owner: openCodeBackgroundWrites });') } },
  { name: 'a settings job\'s default to the background owner restored', rejected: departs(SETTING, 'background at src/node/settingsJobs.ts'),
    files: { 'src/node/settingsJobs.ts': (source) => BACKGROUND_IMPORT + replaceOnce(source, 'owner: job.owner, current:', 'owner: job.owner ?? openCodeBackgroundWrites, current:') } },
  { name: 'a request reply\'s default to the background owner restored', rejected: departs(REPLY, 'background at src/node/materializationRuntime.ts'),
    files: { 'src/node/materializationRuntime.ts': (source) => replaceOnce(source, 'replyToOpenCode(server.client, router, target, reply, admit, owner),',
      'replyToOpenCode(server.client, router, target, reply, admit, owner ?? openCodeBackgroundWrites),') } },
];

for (const { name, files, rejected } of BREAKS) {
  test(`the census rejects ${name}`, () => {
    assert.equal(rejected(openCodeSymbolCensus()), false, 'the unmodified source passes this check');
    assert.equal(rejected(openCodeSymbolCensus(undefined, new Map(Object.entries(files)))), true);
  });
}
