// ------------------------------------------------------------------------------------------------
//                grok-build.ts - Approve Grok launch arguments and verify the session before input
// ------------------------------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import type { GrokBuildControlField, GrokBuildControlSelection, GrokBuildLaunchOption } from '@agen-ai/provider-grok-build';
import { createGrokBuildControlledProvider, type GrokBuildControlledProviderOptions } from '@agen-ai/provider-grok-build/node';
import { runApproved, type HostExample } from './host.js';

export function runGrokBuildExample(input: HostExample<'grok_build', GrokBuildControlSelection, GrokBuildControlField> & {
  options: Omit<GrokBuildControlledProviderOptions, 'version' | 'readApproval'>;
  model: string;
  effortId: string;
  /** For example, { disableWebSearch: true, disallowedTools: ['run_terminal_cmd'], denyRules: ['Edit'] }. */
  launchOptions?: Pick<GrokBuildControlSelection, 'permissionMode' | GrokBuildLaunchOption>;
}) {
  const identity = input.options.sessionIdentity ?? 'reserved';
  // Set options.noAutoUpdate to true only with explicit consent before discovery in a fresh,
  // private home and workspace. Review the same choice again for this Trial.
  const noAutoUpdate = input.options.noAutoUpdate;
  const launch = { ...input.launchOptions };
  // Only use a preapproved profile in a private Grok home. Zero is an explicit percentage.
  const profile = input.options.approvedSettings?.profile;
  const threshold = profile?.autoCompactThresholdPercent;
  const webSettings = profile?.webSettings && 'registered' as const;
  const nativeSources = profile?.nativeSources && 'registered' as const;
  const sandboxProfile = input.options.sandbox?.profile;
  const instructionFiles = profile?.instructionFiles && 'registered' as const;
  return runApproved(input, readApproval => createGrokBuildControlledProvider({
    ...input.options, version: 1, readApproval,
  }), menu => {
    if ((menu.sessionIdentity ?? 'reserved') !== identity) throw new Error('Unexpected Grok session identity policy');
    if (menu.noAutoUpdate !== noAutoUpdate) throw new Error('Unexpected Grok update policy');
    if (menu.webSettings !== webSettings || menu.instructionFiles !== instructionFiles) throw new Error('Unexpected Grok profile');
    if (menu.nativeSources !== nativeSources || menu.sandboxProfile !== sandboxProfile) {
      throw new Error('Unexpected Grok registrations or sandbox');
    }
    const row = menu.models.find(item => item.id === input.model);
    const effort = row?.efforts.find(item => item.id === input.effortId);
    if (!row || !effort) throw new Error('Requested model and effort pair unavailable');
    if (threshold !== undefined && row.autoCompactThresholdPercent !== threshold) {
      throw new Error('Approved Grok compaction threshold unavailable');
    }
    // A sent argument proves delivery only. Stop here if your application requires proof of enforcement.
    for (const field of Object.keys(launch)) {
      const offered = field === 'permissionMode'
        ? launch.permissionMode !== undefined && menu.permissionModes.includes(launch.permissionMode)
        : menu.launchOptions?.some(option => option === field);
      if (!offered) throw new Error('Requested Grok launch option unavailable');
    }
    // Inventory filters use tool IDs. Permission rules have their own names.
    if (launch.tools?.some(id => !menu.includedToolIds?.includes(id))
      || launch.disallowedTools?.some(id => !menu.toolIds?.includes(id))
      || launch.denyRules?.some(rule => !menu.denyRules?.includes(rule))) {
      throw new Error('Requested Grok tool filter or permission rule unavailable');
    }
    const settings = {
      ...launch, model: row.id, effort: effort.id,
      ...(noAutoUpdate && { noAutoUpdate }),
      ...(nativeSources && { nativeSources }), ...(sandboxProfile && { sandboxProfile }),
      ...(webSettings && { webSettings }), ...(instructionFiles && { instructionFiles }),
      ...(threshold !== undefined && { autoCompactThresholdPercent: threshold }),
    };
    const required: GrokBuildControlField[] = threshold === undefined ? [] : ['autoCompactThresholdPercent'];
    if (instructionFiles) required.push('instructionFiles');
    // Opt in only for an isolated home and workspace. Review this policy before the native ID exists.
    if (identity === 'provider-assigned') return {
      selection: { sessionIdentity: identity, ...settings },
      requireBeforeInput: ['sessionIdentity', 'model', 'samplingModel', 'effort', ...required],
    };
    // Reserve a fresh ID, distinct from both the discovery probe and the protocol session.
    return {
      selection: { reservationId: randomUUID(), ...settings },
      requireBeforeInput: ['reservationId', 'model', 'effort', 'samplingModel', ...required],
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
