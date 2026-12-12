// ------------------------------------------------------------------------------------------------
//                description.typecheck.ts - Public Grok Build description types
// ------------------------------------------------------------------------------------------------

import { GROK_BUILD_PROVIDER_DESCRIPTION } from '@agen-ai/provider-grok-build';
import type { ProviderDescription } from '@agen-ai/provider-kit';

export const description: ProviderDescription = GROK_BUILD_PROVIDER_DESCRIPTION;
export const platforms: readonly ['darwin', 'linux'] = GROK_BUILD_PROVIDER_DESCRIPTION.platforms;
