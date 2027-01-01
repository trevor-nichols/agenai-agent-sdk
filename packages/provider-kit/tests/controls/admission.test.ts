// ------------------------------------------------------------------------------------------------
//                admission.test.ts - Synchronous approval, expiry and send boundaries
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentInstanceId, parseAgentSessionId } from '@agen-ai/agent-protocol';

import { createControlAdmission, readControlAuthority } from '../../src/controls/admission.js';
import {
  ControlError, type ControlApproval, type ControlPhase, type ControlReasonCode, type ControlScope,
} from '../../src/controls/types.js';

const instanceId = parseAgentInstanceId('instance:one');
const sessionId = parseAgentSessionId('session:one');
const authority = 'revision-one';
type Approval = ControlApproval<'fixture'>;
const token = () => Object.freeze({}) as Approval;

function fixture() {
  const approval = token();
  const scope = { instanceId, sessionId, workingDirectory: '/trial' };
  const host = {
    wall: 1_000, tick: 12.5,
    readAuthority: (_id: typeof instanceId): string | null => authority,
    readApproval: (_scope: ControlScope): Approval | null => approval,
  };
  const input = {
    approval, authority, scope, expiresAtMs: 1_100,
    readAuthority: (id: typeof instanceId) => host.readAuthority(id),
    readApproval: (bound: ControlScope) => host.readApproval(bound),
    now: () => host.wall, monotonicNow: () => host.tick,
  };
  return { host, input, approval, guard: createControlAdmission(input) };
}

function refuses(work: () => unknown, code: ControlReasonCode, phase: ControlPhase) {
  assert.throws(work, (error: unknown) => {
    assert.ok(error instanceof ControlError);
    assert.equal(error.reason.code, code);
    assert.equal(error.reason.phase, phase);
    assert.doesNotMatch(String(error) + JSON.stringify(error), /private detail/u);
    return true;
  });
}

test('claim snapshots scope and readers and checks the same host decision at each boundary', () => {
  const { host, input, approval, guard } = fixture();
  const seen: ControlScope[] = [];
  const ids: string[] = [];
  input.scope.workingDirectory = '/changed';
  input.readApproval = () => null;
  host.readApproval = (bound) => {
    assert.ok(Object.isFrozen(bound));
    seen.push(bound);
    return approval;
  };
  host.readAuthority = (id) => { ids.push(id); return authority; };
  guard.claim();
  refuses(guard.claim, 'reused', 'open');
  guard.check();
  guard.reserveSend();
  refuses(guard.reserveSend, 'reused', 'send');
  refuses(guard.claim, 'reused', 'open');
  assert.deepEqual(seen, Array(3).fill({ instanceId, sessionId, workingDirectory: '/trial' }));
  assert.deepEqual(ids, Array(3).fill(instanceId));
});

test('checking a native request after dispatch preserves the reservation and detects withdrawal', () => {
  const { host, guard } = fixture();
  guard.claim();
  guard.reserveSend();
  guard.check();
  refuses(guard.reserveSend, 'reused', 'send');
  host.readApproval = () => null;
  refuses(guard.check, 'denied', 'open');
  refuses(guard.reserveSend, 'canceled', 'send');
});

test('a pending answer cannot outlive the launch or regain the primary send', () => {
  for (const clock of ['wall', 'tick'] as const) {
    const { guard, host, approval } = fixture();
    guard.claim();
    guard.reserveSend();
    host.readApproval = () => {
      host[clock] += 100;
      return approval;
    };
    refuses(() => guard.check(undefined, 'send'), 'expired', 'send');
    refuses(guard.reserveSend, 'canceled', 'send');
  }
});

test('a missing or copied approval consumes the attempt even if restored', () => {
  for (const choice of [null, token()]) {
    const { host, approval, guard } = fixture();
    host.readApproval = () => choice;
    refuses(guard.claim, 'denied', 'open');
    host.readApproval = () => approval;
    refuses(guard.claim, 'canceled', 'open');
  }
});

test('concurrent openings permit one native write and a lost reply never permits replay', async () => {
  const { guard } = fixture();
  let writes = 0;
  const open = async () => {
    guard.claim();
    await Promise.resolve();
    guard.reserveSend();
    writes += 1;
    throw new Error('lost reply');
  };
  const [owner, competitor] = await Promise.allSettled([open(), open()]);
  assert.equal(owner.status, 'rejected');
  assert.equal(owner.reason.message, 'lost reply');
  assert.equal(competitor.status, 'rejected');
  assert.equal(competitor.reason.reason.code, 'reused');
  refuses(guard.reserveSend, 'reused', 'send');
  assert.equal(writes, 1);
});

test('send requires a claim and any subsequent authority change permanently fences the launch', () => {
  refuses(fixture().guard.reserveSend, 'denied', 'send');
  refuses(fixture().guard.check, 'denied', 'open');
  const { guard, host, approval } = fixture();
  guard.claim();
  host.readApproval = () => {
    host.readAuthority = () => 'replacement';
    return approval;
  };
  refuses(guard.reserveSend, 'stale', 'send');
  host.readApproval = () => approval;
  host.readAuthority = () => authority;
  refuses(guard.reserveSend, 'canceled', 'send');
});

test('independent launches with identical scope cannot borrow approvals', () => {
  const left = fixture();
  const right = fixture();
  left.guard.claim();
  right.guard.claim();
  left.host.readApproval = () => right.approval;
  refuses(left.guard.check, 'denied', 'open');
  right.guard.reserveSend();
});

test('callback reentry invalidates the outer call even if the nested refusal is caught', () => {
  const actions = ['claim', 'check', 'reserveSend'] as const;
  for (const outer of actions) {
    for (const inner of actions) {
      for (const reader of ['readAuthority', 'readApproval'] as const) {
        const { guard, host, approval } = fixture();
        if (outer !== 'claim') guard.claim();
        const reenter = () => assert.throws(guard[inner], ControlError);
        if (reader === 'readApproval') host.readApproval = () => { reenter(); return approval; };
        else host.readAuthority = () => { reenter(); return authority; };
        refuses(guard[outer], 'canceled', outer === 'reserveSend' ? 'send' : 'open');
        refuses(guard.reserveSend, 'canceled', 'send');
      }
    }
  }
});

test('revocation from the final callback wins and cannot be reversed', () => {
  const { guard, host } = fixture();
  guard.claim();
  host.readAuthority = () => { guard.revoke(); return authority; };
  refuses(guard.reserveSend, 'canceled', 'send');
  guard.revoke();
  refuses(guard.reserveSend, 'canceled', 'send');
});

test('expiry includes waiting for consent and time in callbacks, using both clocks', () => {
  const { input } = fixture();
  refuses(() => createControlAdmission({ ...input, expiresAtMs: Number.NaN }), 'invalid', 'prepare');
  refuses(() => createControlAdmission({ ...input, expiresAtMs: 1_000 }), 'expired', 'prepare');
  const waiting = fixture();
  waiting.host.tick += 100;
  refuses(waiting.guard.claim, 'expired', 'open');
  for (const clock of ['wall', 'tick'] as const) {
    const { guard, host } = fixture();
    guard.claim();
    host[clock] += 99;
    guard.check();
    host.readAuthority = () => { host[clock] += 1; return authority; };
    refuses(guard.reserveSend, 'expired', 'send');
    refuses(guard.reserveSend, 'canceled', 'send');
  }
});

test('a turn deadline narrows both approval clocks through dispatch and later grants', () => {
  for (const clock of ['wall', 'tick'] as const) {
    for (const deadline of [1_050, 1_200]) {
      const { host, guard, input } = fixture();
      const lifetime = Math.min(deadline, input.expiresAtMs) - host.wall;
      const beforeClaim = 20;
      host[clock] += beforeClaim;
      guard.claim();
      guard.limitTo(deadline);
      guard.check(undefined, 'send');
      // Advance to one millisecond before the earlier deadline.
      host[clock] += lifetime - beforeClaim - 1;
      guard.reserveSend();
      host[clock]++;
      refuses(() => guard.check(undefined, 'send'), 'expired', 'send');
    }
    const { host, guard } = fixture();
    guard.claim();
    guard.limitTo(1_050);
    refuses(() => guard.reserveSend(() => { host[clock] += 50; }), 'expired', 'send');
  }
});

test('a regressing or invalid clock cannot prolong a previously checked launch', () => {
  for (const clock of ['wall', 'tick'] as const) {
    const { guard, host } = fixture();
    host[clock] += 10;
    guard.claim();
    host[clock] -= 1;
    refuses(guard.check, 'stale', 'open');
    host[clock] += 1;
    refuses(guard.reserveSend, 'canceled', 'send');
    const second = fixture();
    second.host[clock] = Number.NaN;
    refuses(second.guard.claim, 'unavailable', 'open');
  }
});

test('discovery and admission reject unsafe authority and consume unexpected rejected promises', async () => {
  assert.equal(readControlAuthority(() => authority, instanceId), authority);
  for (const invalid of [null, '', ' ', ' leading', 'line\nbreak', '\ud800', 'x'.repeat(1025)]) {
    refuses(() => readControlAuthority(() => invalid, instanceId), 'unavailable', 'discover');
  }
  const failure = () => { throw new Error('private detail'); };
  refuses(() => readControlAuthority(failure, instanceId), 'unavailable', 'discover');
  for (const reader of ['readApproval', 'readAuthority'] as const) {
    for (const callback of [failure, async () => failure(), () => ({ get then() { return failure(); } })]) {
      const { guard, host } = fixture();
      guard.claim();
      // JavaScript callers may supply async functions despite the synchronous public signature.
      Object.assign(host, { [reader]: callback });
      refuses(guard.reserveSend, 'unavailable', 'send');
      refuses(guard.reserveSend, 'canceled', 'send');
    }
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
});

test('authority drift while preparing a prompt keeps the send phase on the thrown error', () => {
  const { guard, host } = fixture();
  guard.claim();
  host.readAuthority = () => 'different';
  refuses(() => guard.check(undefined, 'send'), 'stale', 'send');
  refuses(() => guard.reserveSend(), 'canceled', 'send');
});

test('revocation retires pending decisions exactly once after the original dispatch', () => {
  for (const explicit of [true, false]) {
    const { host, guard } = fixture();
    let retired = 0;
    guard.approvalSignal.addEventListener('abort', () => { retired++; });
    guard.claim();
    guard.reserveSend();
    assert.equal(guard.approvalSignal.aborted, false);
    if (explicit) guard.revoke();
    else {
      host.readApproval = () => null;
      refuses(guard.check, 'denied', 'open');
    }
    guard.revoke();
    assert.equal(guard.approvalSignal.aborted, true);
    assert.equal(retired, 1);
    refuses(guard.check, 'canceled', 'open');
  }
});
