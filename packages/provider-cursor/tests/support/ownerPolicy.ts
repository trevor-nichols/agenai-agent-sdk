// ------------------------------------------------------------------------------------------------
//                ownerPolicy.ts - The joined writes each operation owns, and every hand-off's traced owner - Dependencies: ownerProvenance
// ------------------------------------------------------------------------------------------------
// A hand-off is accepted when its write has one origin in every branch: a write its operation creates and returns
// a receipt for (`operationOwners`), or a write parameter it forwards, whose default, if any, is a declared cleanup
// owner (`cleanupOwners`). Every hand-off the provider has today is pinned to its origin, so a changed owner fails
// even when the new one is another listed write; a new hand-off, such as a faithful helper's, is judged by the
// rules alone. No owner is allowed only where the pin says so, for cleanup no caller waits on.

import { ownerLabel, type cursorOwnerProvenance } from './ownerProvenance.js';

const session = 'src/node/session.ts createCursorSession';
const open = 'src/node/driver.ts createCursorProviderDriver.driver.createInstance.open';
const operation = `${session}.session.operations.invokeOperation`;
const selection = `${session}.session.configuration.applyConfigurationSelection`;

/** Writes whose operation returns its caller a receipt for them. */
export const operationOwners = [
  'src/node/authentication.ts createCursorAuthentication.startSignOut.write',
  `${open}.write`,
  'src/node/loginAttempt.ts createCursorLoginAttempt.write',
  `${session}.close.cleanup.write`,
  `${selection}.write`,
  `${session}.settleOperation.write`,
  'src/node/turn.ts startCursorRun.newStop.write',
  'src/node/turn.ts startCursorRun.write',
  'src/node/turnSteering.ts createCursorSteering.steer.write',
];
/** Defaults for a cleanup no caller waits on: instance disposal, an opening's own failure and `retryCleanup`. */
export const cleanupOwners = ['src/node/driver.ts cursorAgentDisposal.write', 'src/node/initialRun.ts ownCursorInitialRun.release.write'];

const forwards = (site: string, fallback?: string) => `forwards ${site}${fallback ? `, else its default ${fallback}` : ''}`;
const owner = (site: string) => `owner ${site}`;
export const pinnedOwners: Readonly<Record<string, string>> = {
  'src/node/authentication.ts createCursorAuthentication.start.run native.dispatch#3': owner('src/node/loginAttempt.ts createCursorLoginAttempt.write'),
  'src/node/authentication.ts createCursorAuthentication.startSignOut.settled native.dispatch#3':
    owner('src/node/authentication.ts createCursorAuthentication.startSignOut.write'),
  // An opening that failed closes its agent; its caller already has the failure.
  [`${open}.openAgent closeAgent#0`]: 'no owner',
  // Kept for instance disposal, which closes it without a caller.
  [`${open}.openAgent widened closeAgent`]: 'no owner',
  [`${open}.openAgent.agent native.dispatch#3`]: forwards(`${open}.openAgent.write`),
  // Reconcile a late executor before disposal and release any pending reservation in finally.
  [`${open}.openAgent.closeAgent initialRun.release#0`]: forwards(`${open}.openAgent.closeAgent.write`),
  [`${open}.openAgent.closeAgent disposeAgent#0`]: forwards(`${open}.openAgent.closeAgent.write`),
  [`${open}.openAgent.closeAgent initialRun.release#0 (2)`]: forwards(`${open}.openAgent.closeAgent.write`),
  [`${open}.openAgent.management native.dispatch#3`]: forwards(`${open}.openAgent.management.write`),
  // A configuration candidate abandoned after its caller left, or for another conversation.
  [`${open}.openAgent.reconfigure.abandon widened close`]: 'no owner',
  [`${open}.openAgent.reconfigure.candidate native.dispatch#3`]: forwards(`${open}.openAgent.reconfigure.write`),
  // The runtime's `retryCleanup`, which has no signal and no receipt.
  [`${open}.openAgent.retryCleanup closeAgent#0`]: 'no owner',
  [`${open}.openAgent.retryCleanup widened closeAgent`]: 'no owner',
  [`${open}.operation openAgent#1`]: owner(`${open}.write`),
  'src/node/driver.ts cursorAgentDisposal native.dispatch#3': forwards(cleanupOwners[0]!, cleanupOwners[0]),
  'src/node/initialRun.ts ownCursorInitialRun.release releaseReservation#0': forwards(cleanupOwners[1]!, cleanupOwners[1]),
  'src/node/initialRun.ts ownCursorInitialRun.releaseReservation native.dispatch#3':
    forwards('src/node/initialRun.ts ownCursorInitialRun.releaseReservation.write'),
  'src/node/native.ts createCursorNative.dispatch write.register': forwards('src/node/native.ts createCursorNative.dispatch.write'),
  [`${session}.close.cleanup native.trackClose#1`]: owner(`${session}.close.cleanup.write`),
  [`${session}.close.cleanup.result.disposeOwned dispose#0`]: owner(`${session}.close.cleanup.write`),
  [`${selection}.result.work previous#0`]: owner(`${selection}.write`),
  [`${selection}.result.work reconfigure#1`]: owner(`${selection}.write`),
  [`${operation} initialRun?.release#0`]: forwards(`${operation}.write`),
  [`${operation} manage#0`]: forwards(`${operation}.write`),
  [`${operation} native.dispatch#3`]: forwards(`${operation}.write`),
  [`${operation}.execution.start native.dispatch#3`]: forwards(`${operation}.execution.start.write`),
  [`${session}.settleOperation run#0`]: owner(`${session}.settleOperation.write`),
  [`${session}.startTurn.execution.start.send native.dispatch#3`]: forwards(`${session}.startTurn.execution.start.write`),
  'src/node/turn.ts startCursorRun.dispatchCancel.sent native.dispatch#3': owner('src/node/turn.ts startCursorRun.newStop.write'),
  'src/node/turn.ts startCursorRun.done input.start#3': owner('src/node/turn.ts startCursorRun.write'),
  'src/node/turn.ts startCursorRun.newStop native.trackStop#1': owner('src/node/turn.ts startCursorRun.newStop.write'),
  'src/node/turn.ts startCursorRun.newStop.holdFor native.trackClose#1': owner('src/node/turn.ts startCursorRun.newStop.write'),
  'src/node/turnSteering.ts createCursorSteering.steer.sent native.dispatch#3': owner('src/node/turnSteering.ts createCursorSteering.steer.write'),
};

/** Every way the traced owners depart from the policy, as messages naming the hand-off or creation. */
export function ownerViolations({ handOffs, created }: ReturnType<typeof cursorOwnerProvenance>): string[] {
  const violations: string[] = [];
  const found = new Map(handOffs.map(({ key, origins }) => [key, origins.map(ownerLabel).join(' | ')]));
  for (const [key, label] of Object.entries(pinnedOwners)) {
    const traced = found.get(key);
    if (traced === undefined) violations.push(`${key}: the pinned hand-off is gone`);
    else if (traced !== label) violations.push(`${key}: ${traced} replaced ${label}`);
  }
  for (const { key, origins } of handOffs) {
    if (origins.length !== 1) violations.push(`${key}: the owner differs by branch (${origins.map(ownerLabel).join(' | ')})`);
    for (const origin of origins) {
      if (origin.kind === 'unknown') violations.push(`${key}: the owner is not traced (${origin.reason})`);
      if (origin.kind === 'absent' && pinnedOwners[key] !== 'no owner') violations.push(`${key}: no owner reaches it`);
      if (origin.kind === 'created' && !operationOwners.includes(origin.site)) violations.push(`${key}: ${origin.site} is no operation's write`);
      if (origin.kind === 'forwarded' && origin.fallback && !cleanupOwners.includes(origin.fallback)) {
        violations.push(`${key}: ${origin.fallback} is no declared cleanup owner`);
      }
    }
  }
  const listed = [...operationOwners, ...cleanupOwners];
  for (const site of created) if (!listed.includes(site)) violations.push(`${site}: an unlisted write is created`);
  for (const site of listed) if (!created.includes(site)) violations.push(`${site}: a listed owner is no longer created`);
  return violations;
}
