// ------------------------------------------------------------------------------------------------
//                invalid.typecheck.ts - Public controls reject incompatible callers at compile time
// ------------------------------------------------------------------------------------------------

import { scriptedProvider, type Options } from './provider.js';

declare const trusted: Options;
declare const other: import('@agen-ai/provider-kit').ControlOptions<'another-provider'>;

// @ts-expect-error The caller must opt in to this version explicitly.
scriptedProvider({ readAuthority: trusted.readAuthority, readApproval: trusted.readApproval });
// @ts-expect-error An unknown contract version cannot be admitted.
scriptedProvider({ ...trusted, version: 2 });
// @ts-expect-error An approval handle is specific to one provider.
scriptedProvider({ ...trusted, readApproval: other.readApproval });
// @ts-expect-error A serializable object cannot mint consent.
scriptedProvider({ ...trusted, readApproval: () => ({}) });
// @ts-expect-error The final write cannot wait for an asynchronous authority callback.
scriptedProvider({ ...trusted, readAuthority: async () => 'revision' });

const { controlled } = scriptedProvider(trusted);
declare const input: Parameters<typeof controlled.prepare>[0];
// @ts-expect-error Selection uses only the provider's closed native model identifiers.
controlled.prepare({ ...input, selection: { model: 'unknown' } });
// @ts-expect-error The fake has no evidence contract for effort.
controlled.prepare({ ...input, requireBeforeInput: ['effort'] });
const result = controlled.prepare(input);
// @ts-expect-error A rejected preparation has no launch authority.
result.launch.approval;
if (result.kind === 'ready') {
  // @ts-expect-error A consumer cannot rewrite an approved proposal.
  result.launch.proposal.selection.model = 'fake-model';
}
