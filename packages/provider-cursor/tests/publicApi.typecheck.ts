// ------------------------------------------------------------------------------------------------
//                publicApi.typecheck.ts - Published Cursor provider description declaration
// ------------------------------------------------------------------------------------------------

import { CURSOR_PROVIDER_DESCRIPTION } from '@agen-ai/provider-cursor';
import type { ProviderDescription } from '@agen-ai/provider-kit';

export const description: ProviderDescription = CURSOR_PROVIDER_DESCRIPTION;
export const platforms: readonly ['darwin', 'linux'] = CURSOR_PROVIDER_DESCRIPTION.platforms;
