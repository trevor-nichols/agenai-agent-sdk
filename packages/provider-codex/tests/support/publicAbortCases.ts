import assert from 'node:assert/strict';

import {
  parseAgentCollaborationId,
  parseAgentEnvironmentId,
  parseAgentGeneratedResourceId,
  parseAgentOperationId,
  parseAgentOperationInvocationId,
  parseAgentProviderConversationId,
  parseAgentProviderHistoryAnchor,
  parseAgentSessionId,
  parseAgentTurnId,
} from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../../src/node/interactionCatalog.js';
import { codexSessionInput } from './codexHarness.js';
import { CANCEL_REQUEST } from './plantedTurns.js';
import { acknowledgeTurn, completeTurn, type lifecyclePeer, startTurn, threadId } from './publicLifecycleHarness.js';
import { isCodexAppServerRequest } from '../../src/node/protocol.js';
import { providerOutputIterator, readEventsUntil } from './providerExecutionReader.js';

type Peer = Awaited<ReturnType<typeof lifecyclePeer>>;
type AbortCase = (peer: Peer, signal: AbortSignal) => Promise<void>;
type Invocation = (peer: Peer, signal: AbortSignal) => unknown;

const environmentId = parseAgentEnvironmentId('public-environment');
const turnId = parseAgentTurnId('review-turn');
const methodCanceled = { name: 'AbortError' };
const done = { done: true, value: undefined };
const close = { reason: 'other' } as const;

function rejects(invoke: Invocation): AbortCase {
  return async (peer, signal) => {
    await assert.rejects(Promise.resolve().then(() => invoke(peer, signal)), methodCanceled);
  };
}

function sessionCase(invoke: (session: AgentProviderSession, signal: AbortSignal) => unknown): AbortCase {
  return async (peer, signal) => {
    const session = await peer.open();
    const frames = peer.wire.length;
    try {
      await assert.rejects(Promise.resolve().then(() => invoke(session, signal)), methodCanceled);
      assert.equal(peer.wire.length, frames);
    } finally {
      await session.close(close);
    }
  };
}

function auth(peer: Peer) {
  const authentication = peer.instance.adapter.authentication;
  assert.equal(authentication.kind, 'supported');
  return authentication;
}

function quota(peer: Peer) {
  const accountQuota = peer.instance.accountQuota;
  assert.equal(accountQuota.kind, 'query_and_observe');
  return accountQuota;
}

function readInput(peer: Peer, signal: AbortSignal) {
  const { configuration, sessionId, onBindingCreated } = codexSessionInput({ workingDirectory: peer.workingDirectory });
  return { configuration, sessionId, onBindingCreated, workingDirectory: peer.workingDirectory, signal };
}

function compact(signal: AbortSignal) {
  return {
    invocation: { invocationId: parseAgentOperationInvocationId('public-compaction'),
      operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID), expectedRevision: 1, values: [] },
    observationTurnId: turnId, signal,
  };
}

export const readAbortCalls: Readonly<Record<string, Invocation>> = {
  checkReadiness: (peer, signal) => peer.instance.checkReadiness({ signal }),
  'configuration.listConfiguration': (peer, signal) => peer.instance.configuration!.listConfiguration({ signal }),
  'authenticationState.read': (peer, signal) => peer.instance.authenticationState!.read({ signal }),
  'environment.readEnvironment': (peer, signal) => {
    const port = peer.instance.environment;
    assert.ok(port.kind === 'read' || port.kind === 'read_and_watch');
    return port.readEnvironment({
      configuration: readInput(peer, signal).configuration, workingDirectory: peer.workingDirectory, environmentId, signal,
    });
  },
  'accountQuota.query': (peer, signal) => quota(peer).query({ signal }),
  'adapter.createSession': (peer, signal) => peer.open({ signal }),
  'adapter.resumption.resumeSession': (peer, signal) => {
    const port = peer.instance.adapter.resumption;
    assert.equal(port.kind, 'supported');
    return port.resumeSession({ ...readInput(peer, signal), binding: { conversationId: parseAgentProviderConversationId(threadId) } });
  },
  'adapter.branching.branchSession': (peer, signal) => {
    const port = peer.instance.adapter.branching;
    assert.equal(port.kind, 'through_turn');
    return port.branchSession({
      ...readInput(peer, signal),
      source: { sessionId: parseAgentSessionId('source'), binding: { conversationId: parseAgentProviderConversationId(threadId) },
        throughTurn: { turnId, historyAnchor: parseAgentProviderHistoryAnchor('test-anchor') } },
    });
  },
  'adapter.authentication.signOut': (peer, signal) => auth(peer).signOut!({ signal }),
};

const watch = (session: AgentProviderSession, signal: AbortSignal) => {
  assert.equal(session.environment.kind, 'read_and_watch');
  return session.environment.watchEnvironment({ environmentId, signal })[Symbol.asyncIterator]();
};

const preAbortedTurn = async (peer: Peer, alreadyAborted: AbortSignal, operation: 'start' | 'next' | 'return' | 'throw') => {
  const session = await peer.open();
  try {
    if (operation === 'start') {
      assert.throws(() => startTurn(session, alreadyAborted), methodCanceled);
      assert.deepEqual(await providerOutputIterator(startTurn(session).outputs).return!(), done);
    } else {
      const caller = new AbortController();
      const iterator = providerOutputIterator(startTurn(session, caller.signal).outputs);
      caller.abort(alreadyAborted.reason);
      if (operation === 'return') {
        assert.deepEqual(await iterator.return!(), done);
      } else if (operation === 'throw') {
        const thrown = new Error('stop the reader');
        await assert.rejects(() => iterator.throw!(thrown), (error) => error === thrown);
      } else {
        await assert.rejects(() => iterator.next(), {
          name: peer.api === 'raw' ? 'ProviderTurnNotStartedError' : 'AbortError',
        });
      }
    }
    assert.deepEqual(peer.writes('turn/start'), []);
  } finally {
    await session.close(close);
  }
};

const loginReader = (peer: Peer, signal: AbortSignal) =>
  auth(peer).start({ attemptId: 'public-sign-in', flow: 'browser', signal })[Symbol.asyncIterator]();

async function loginAborted(peer: Peer, signal: AbortSignal, operation: 'start' | 'next' | 'return' | 'throw') {
  if (operation === 'start' && peer.api === 'registry') {
    await assert.rejects(() => loginReader(peer, signal).next(), methodCanceled);
    return;
  }
  const caller = new AbortController();
  const reader = loginReader(peer, operation === 'start' ? signal : caller.signal);
  caller.abort(signal.reason);
  if (operation === 'return') {
    assert.deepEqual(await reader.return!(), done);
  } else if (operation === 'throw') {
    // The raw sign-in reader implements no optional throw; the registry's releases the reader.
    if (peer.api === 'raw') assert.equal(reader.throw, undefined);
    else {
      const thrown = new Error('stop the sign-in reader');
      await assert.rejects(() => reader.throw!(thrown), (error) => error === thrown);
      assert.deepEqual(await reader.next(), done);
    }
  } else {
    const result = await reader.next();
    assert.equal(result.done, false);
    assert.equal(result.value.kind, 'authentication');
    assert.equal(result.value.progress.status, 'canceled');
    assert.deepEqual(await reader.next(), done);
  }
  assert.deepEqual(peer.writes('account/login/start'), []);
}

async function observeAbortedQuota(peer: Peer, signal: AbortSignal) {
  const reader = quota(peer).observe({ signal })[Symbol.asyncIterator]();
  if (peer.api === 'raw') assert.deepEqual(await reader.next(), done);
  else await assert.rejects(() => reader.next(), methodCanceled);
}

export const publicAbortCases: Readonly<Record<string, AbortCase>> = {
  ...Object.fromEntries(Object.entries(readAbortCalls).map(([name, call]) => [name, rejects(call)])),
  'configuration.readInputCapability': rejects((peer, signal) =>
    peer.instance.configuration!.readInputCapability!({ signal, declared: peer.instance.capabilities.input })),
  'adapter.authentication.cancel': rejects((peer, signal) => auth(peer).cancel({ attemptId: 'public-sign-in', signal })),
  'adapter.authentication.start': (peer, signal) => loginAborted(peer, signal, 'start'),
  'adapter.authentication.start().[Symbol.asyncIterator]': (peer, signal) => loginAborted(peer, signal, 'next'),
  'adapter.authentication.start().[Symbol.asyncIterator]().next': (peer, signal) => loginAborted(peer, signal, 'next'),
  'adapter.authentication.start().[Symbol.asyncIterator]().return': (peer, signal) => loginAborted(peer, signal, 'return'),
  'adapter.authentication.start().[Symbol.asyncIterator]().throw': (peer, signal) => loginAborted(peer, signal, 'throw'),
  'accountQuota.observe': observeAbortedQuota,
  'accountQuota.observe().[Symbol.asyncIterator]': observeAbortedQuota,
  'accountQuota.observe().[Symbol.asyncIterator]().next': observeAbortedQuota,
  'accountQuota.observe().[Symbol.asyncIterator]().return': async (peer, signal) => {
    assert.deepEqual(await quota(peer).observe({ signal })[Symbol.asyncIterator]().return!(), done);
  },
  'session.close': sessionCase((session, signal) => session.close({ ...close, signal })),
  'session.collaboration.controlCollaboration': sessionCase((session, signal) => {
    assert.equal(session.collaboration.kind, 'supported');
    return session.collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId: parseAgentCollaborationId('other') }, signal });
  }),
  'session.configuration.applyConfigurationSelection': sessionCase((session, signal) => {
    assert.equal(session.configuration.kind, 'selectable');
    return session.configuration.applyConfigurationSelection({ signal, selection: { key: 'model', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'codex-default' } } });
  }),
  'session.configuration.listConfiguration': sessionCase((session, signal) => {
    assert.equal(session.configuration.kind, 'selectable');
    return session.configuration.listConfiguration({ signal });
  }),
  'session.generatedResources.getGeneratedResource': sessionCase((session, signal) => {
    assert.equal(session.generatedResources.kind, 'supported');
    return session.generatedResources.getGeneratedResource({ signal, resourceId: parseAgentGeneratedResourceId('resource') });
  }),
  'session.interruption.interruptTurn': sessionCase((session, signal) => {
    assert.equal(session.interruption.kind, 'supported');
    return session.interruption.interruptTurn({ signal, turnId, reason: 'user_requested' });
  }),
  'session.steering.steerTurn': sessionCase((session, signal) => {
    assert.equal(session.steering.kind, 'supported');
    return session.steering.steerTurn({ signal, turnId, parts: [{ type: 'text', text: 'Continue.' }] });
  }),
  'session.managedContent.listManagedContent': sessionCase((session, signal) => {
    assert.equal(session.managedContent.kind, 'supported');
    return session.managedContent.listManagedContent({ signal });
  }),
  'session.operations.invokeOperation': sessionCase((session, signal) => {
    assert.equal(session.operations.kind, 'supported');
    return session.operations.invokeOperation(compact(signal));
  }),
  'session.operations.listOperations': sessionCase((session, signal) => {
    assert.equal(session.operations.kind, 'supported');
    return session.operations.listOperations({ signal });
  }),
  'session.environment.readEnvironment': sessionCase((session, signal) => {
    assert.ok(session.environment.kind !== 'unsupported');
    return session.environment.readEnvironment({ environmentId, signal });
  }),
  'session.environment.watchEnvironment': sessionCase((session, signal) => watch(session, signal).next()),
  'session.environment.watchEnvironment().[Symbol.asyncIterator]': sessionCase((session, signal) => watch(session, signal).next()),
  'session.environment.watchEnvironment().[Symbol.asyncIterator]().next': sessionCase((session, signal) => watch(session, signal).next()),
  'session.startTurn': (peer, signal) => preAbortedTurn(peer, signal, 'start'),
  'session.startTurn().outputs.[Symbol.asyncIterator]': (peer, signal) => preAbortedTurn(peer, signal, 'next'),
  'session.startTurn().outputs.[Symbol.asyncIterator]().next': (peer, signal) => preAbortedTurn(peer, signal, 'next'),
  'session.startTurn().outputs.[Symbol.asyncIterator]().return': (peer, signal) => preAbortedTurn(peer, signal, 'return'),
  'session.startTurn().outputs.[Symbol.asyncIterator]().throw': (peer, signal) => preAbortedTurn(peer, signal, 'throw'),
  'session.startTurn().resolveRequest': async (peer, signal) => {
    const session = await peer.open();
    peer.state.hook = (message, native) => {
      if (!isCodexAppServerRequest(message) || message.method !== 'turn/start') return false;
      acknowledgeTurn(message, native, true);
      return true;
    };
    const execution = startTurn(session);
    try {
      const events = await readEventsUntil(execution.outputs, (event) => event.type === 'request.opened', 'the public approval');
      const opened = events.at(-1);
      assert.ok(opened?.type === 'request.opened');
      const frames = peer.wire.length;
      await assert.rejects(() => Promise.resolve(execution.resolveRequest({ signal, resolution: CANCEL_REQUEST(opened.payload.request) })), methodCanceled);
      assert.equal(peer.wire.length, frames);
    } finally {
      peer.state.hook = (message, native) => {
        if (!isCodexAppServerRequest(message) || message.method !== 'turn/interrupt') return false;
        native.push({ id: message.id, result: {} });
        completeTurn(native);
        return true;
      };
      await session.close(close);
    }
  },
};

export const publicLifecycleExceptions: Readonly<Record<string, string>> = {
  '.:parseCodexControlReceipt': 'Pure synchronous receipt replay without a caller signal',
  '.:parseCodexTurnSelection': 'Pure synchronous evidence validation without a caller signal',
  '.:createCodexCapabilities': 'Pure capability data, without a caller signal',
  './node:createCodexProviderDriver': 'Synchronous driver construction, without a caller signal',
  './node:createCodexProviderDriver().materialize': 'Synchronous Codex instance construction, without a caller signal',
  './node:createCodexControlledProvider': 'Synchronous construction of the controlled driver without a caller signal',
  './node:createCodexControlledProvider().driver.materialize': 'Asynchronous instance registration takes no caller signal',
  './node:createCodexControlledProvider().prepare': 'Synchronous validation and creation of a one-use proposal',
  './node:createCodexControlledProvider().prepare().launch.readOutput': 'Optional synchronous read of the approved private output request',
  './node:createCodexControlledProvider().prepare().launch.receipt': 'Synchronous snapshot of the existing observations',
  './node:createCodexControlledProvider().prepare().launch.revoke': 'Synchronous revocation without a caller wait',
  './node:createVerifiedCodexProvider': 'Synchronous construction of the verified driver and discovery function',
  './node:createVerifiedCodexProvider().driver.materialize': 'Synchronous verified instance construction with no caller wait',
  './node:prepareCodexGuest': 'Stages the supervisor in a new build directory without a caller signal',
  dispose: 'Cleanup is owned by the disposal deadline and has no caller cancellation parameter',
  reportApplicationCallbackFailure: 'Synchronous reporting for the registry, without a caller signal',
  'adapter.authentication.listMethods': 'Codex exposes its sign-in flows without an additional method catalog',
  'adapter.authentication.respond': 'Codex sign-in has no terminal-input method',
  'accountQuota.observe().[Symbol.asyncIterator]().throw': 'The quota iterator does not implement optional throw',
  'environment.watchEnvironment': 'Codex instance discovery supports read only',
  'environment.watchEnvironment().[Symbol.asyncIterator]': 'Codex instance discovery supports read only',
  'environment.watchEnvironment().[Symbol.asyncIterator]().next': 'Codex instance discovery supports read only',
  'environment.watchEnvironment().[Symbol.asyncIterator]().return': 'Codex instance discovery supports read only',
  'environment.watchEnvironment().[Symbol.asyncIterator]().throw': 'Codex instance discovery supports read only',
  'session.collaboration.spawnCollaboration': 'Codex collaboration exposes native observations only',
  'session.startTurn().input.sendMessage': 'Codex does not expose the optional execution input',
  'session.environment.watchEnvironment().[Symbol.asyncIterator]().return': 'Returning an unread generator has no caller wait',
  'session.environment.watchEnvironment().[Symbol.asyncIterator]().throw': 'Throwing into an unread generator has no caller wait',
};
