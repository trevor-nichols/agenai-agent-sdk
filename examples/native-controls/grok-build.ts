// ------------------------------------------------------------------------------------------------
//                grok-build.ts - Approve one Grok session identity policy and verify its sampling model
// ------------------------------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import type { GrokBuildControlField, GrokBuildControlSelection } from '@agen-ai/provider-grok-build';
import { createGrokBuildControlledProvider, type GrokBuildControlledProviderOptions } from '@agen-ai/provider-grok-build/node';
import { runApproved, type HostExample } from './host.js';

export function runGrokBuildExample(input: HostExample<'grok_build', GrokBuildControlSelection, GrokBuildControlField> & {
  options: Omit<GrokBuildControlledProviderOptions, 'version' | 'readApproval'>;
  model: string;
  effortId: string;
}) {
  const identity = input.options.sessionIdentity ?? 'reserved';
  return runApproved(input, readApproval => createGrokBuildControlledProvider({
    ...input.options, version: 1, readApproval,
  }), menu => {
    if ((menu.sessionIdentity ?? 'reserved') !== identity) throw new Error('Unexpected Grok session identity policy');
    const row = menu.models.find(item => item.id === input.model);
    const effort = row?.efforts.find(item => item.id === input.effortId);
    if (!row || !effort) throw new Error('Requested model and effort pair unavailable');
    // Opt in only for an isolated home and workspace. Review this policy before the native ID exists.
    if (identity === 'provider-assigned') return {
      selection: { sessionIdentity: identity, model: row.id, effort: effort.id },
      requireBeforeInput: ['sessionIdentity', 'model', 'samplingModel', 'effort'],
    };
    // Reserve a fresh ID, distinct from both the discovery probe and the protocol session.
    return {
      selection: { reservationId: randomUUID(), model: row.id, effort: effort.id },
      requireBeforeInput: ['reservationId', 'model', 'effort', 'samplingModel'],
    };
  }, {}, identity === 'provider-assigned' ? (record, proposal, receipt) => {
    // Keep the native UUID private and distinct from the application's Trial ID.
    const nativeId = record.binding.conversationId;
    return proposal.selection.sessionIdentity === 'provider-assigned' && !Object.hasOwn(proposal.selection, 'reservationId')
      && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(nativeId)
      && nativeId !== record.sessionId && receipt.ids.sessionId === nativeId
      && receipt.proposalRevision === proposal.revision && receipt.send === 'prepared'
      && receipt.fields.some(row => row.field === 'sessionIdentity' && row.required
        && row.selected === 'provider-assigned' && row.outcome === 'matched')
      && !receipt.observations.some(row => row.kind === 'sent' && row.field === 'reservationId');
  } : undefined);
}
