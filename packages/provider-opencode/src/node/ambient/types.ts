// ------------------------------------------------------------------------------------------------
//                types.ts - What a credential store OpenCode reads on its own contributes (item 6) - Dependencies: none
// ------------------------------------------------------------------------------------------------

import type { OpenCodeCredentialObservation } from '../credentialSources.js';

/** A server the provider launched: the environment and working directory OpenCode resolves its stores against. */
export type OpenCodeAmbientLaunch = Readonly<{ env: Readonly<Record<string, string>>; cwd: string; signal?: AbortSignal }>;

export type OpenCodeServiceRecord = Readonly<{ env: Readonly<Record<string, string>>; text?: string }>;

/** What each reader learned and how many sources were untraced or unread. */
export type OpenCodeAmbientCredentials = Readonly<{ observations: readonly OpenCodeCredentialObservation[]; untraced: number; unread: number }>;

export const OPENCODE_AMBIENT_FILE_BYTES = 1_048_576;
/** The files a cache directory holds that are read at most. */
export const OPENCODE_AMBIENT_CACHE_FILES = 256;
