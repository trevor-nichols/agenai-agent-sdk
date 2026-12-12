// ------------------------------------------------------------------------------------------------
//                description.typecheck.ts - Public OpenCode description types
// ------------------------------------------------------------------------------------------------

import type { ProviderDescription } from '@agen-ai/provider-kit';
import { OPENCODE_PROVIDER_DESCRIPTION } from '@agen-ai/provider-opencode';

export const description: ProviderDescription = OPENCODE_PROVIDER_DESCRIPTION;
export const platforms: readonly ['darwin', 'linux'] = OPENCODE_PROVIDER_DESCRIPTION.platforms;
