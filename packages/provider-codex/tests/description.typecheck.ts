// ------------------------------------------------------------------------------------------------
//                description.typecheck.ts - Public Codex description types
// ------------------------------------------------------------------------------------------------

import { CODEX_PROVIDER_DESCRIPTION } from '@agen-ai/provider-codex';
import type { ProviderDescription } from '@agen-ai/provider-kit';

export const description: ProviderDescription = CODEX_PROVIDER_DESCRIPTION;
export const platforms: readonly ['darwin', 'linux'] = CODEX_PROVIDER_DESCRIPTION.platforms;
