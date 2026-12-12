// ------------------------------------------------------------------------------------------------
//                harness.ts - Cursor provider identity and recorded SDK facts - Dependencies: Agent Protocol
// ------------------------------------------------------------------------------------------------

import { parseAgentProviderKey } from '@agen-ai/agent-protocol';

export const CURSOR_PROVIDER_KEY = parseAgentProviderKey('cursor_sdk');
export const CURSOR_RECORDED_SDK_RELEASE = '1.5.2';
export const CURSOR_API_KEY_VARIABLES: readonly string[] = Object.freeze(['GROK_BUILD_API_KEY', 'CURSOR_API_KEY']);
