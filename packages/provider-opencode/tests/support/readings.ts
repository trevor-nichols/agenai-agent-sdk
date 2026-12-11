// ------------------------------------------------------------------------------------------------
//                readings.ts - Where the provider branches on each vocabulary of `tolerance.ts`, in OpenCode's events and answers (D36) - Node test support
// ------------------------------------------------------------------------------------------------

import * as tolerance from '../../src/node/tolerance.js';
import type { OpenCodeVocabulary } from '../../src/node/tolerance.js';

/** Every vocabulary `tolerance.ts` exports. */
export const VOCABULARIES: readonly OpenCodeVocabulary<unknown>[] = (Object.values(tolerance) as unknown[]).filter((value): value is OpenCodeVocabulary<unknown> =>
  value !== null && typeof value === 'object' && typeof (value as OpenCodeVocabulary<unknown>).position === 'string'
  && typeof (value as OpenCodeVocabulary<unknown>).read === 'function');

/** The event positions it branches on; a closed vocabulary reports an unknown value once, an open one never. */
export const EVENT_READING: readonly Readonly<{ vocabulary: OpenCodeVocabulary<unknown>; reported: boolean }>[] = [
  { vocabulary: tolerance.OPENCODE_TOOL_FAILURE, reported: false }, { vocabulary: tolerance.OPENCODE_TOOL_KIND, reported: false },
  { vocabulary: tolerance.OPENCODE_COMPACTION_TRIGGER, reported: true }, { vocabulary: tolerance.OPENCODE_COMPACTION_END_TRIGGER, reported: true },
  { vocabulary: tolerance.OPENCODE_PERMISSION_SOURCE, reported: true }, { vocabulary: tolerance.OPENCODE_FORM_FIELD, reported: true },
  { vocabulary: tolerance.OPENCODE_TODO_STATUS, reported: true }, { vocabulary: tolerance.OPENCODE_TODO_PRIORITY, reported: true },
  { vocabulary: tolerance.OPENCODE_FILE_STATUS, reported: true },
  { vocabulary: tolerance.OPENCODE_STEP_FINISH, reported: true }, { vocabulary: tolerance.OPENCODE_INTERRUPT_REASON, reported: true },
  { vocabulary: tolerance.OPENCODE_TOAST_VARIANT, reported: true }, { vocabulary: tolerance.OPENCODE_TOOL_RESULT_STATUS, reported: true },
];

const integration = (path: string) => new RegExp(`^GET /api/integration(?:/\\{integrationID\\} 200:data|\\s200:data\\[\\])\\.${path}$`, 'u');

/** The answer positions it branches on (`<METHOD> <route> <status>:<path>`). */
export const ANSWER_READING: readonly Readonly<{ vocabulary: OpenCodeVocabulary<unknown>; at: RegExp }>[] = [
  { vocabulary: tolerance.OPENCODE_AGENT_MODE, at: /^GET \/api\/agent 200:data\[\]\.mode$/u },
  { vocabulary: tolerance.OPENCODE_MCP_STATUS, at: /^GET \/api\/mcp 200:data\[\]\.status\.status$/u },
  { vocabulary: tolerance.OPENCODE_INTEGRATION_METHOD, at: integration('methods\\[\\]\\.type') },
  { vocabulary: tolerance.OPENCODE_CONNECTION_TYPE, at: integration('connections\\[\\]\\.type') },
  { vocabulary: tolerance.OPENCODE_CONNECTION_METHOD, at: integration('connections\\[\\]\\.method') },
  { vocabulary: tolerance.OPENCODE_CONNECTION_USABLE, at: integration('connections\\[\\]\\.status\\.status') },
  { vocabulary: tolerance.OPENCODE_OAUTH_MODE, at: /^POST \/api\/integration\/\{integrationID\}\/connect\/oauth 200:data\.mode$/u },
  { vocabulary: tolerance.OPENCODE_OAUTH_STATUS, at: /^GET \/api\/integration\/\{integrationID\}\/connect\/oauth\/\{attemptID\} 200:data\.status$/u },
  { vocabulary: tolerance.OPENCODE_QUOTA_STATUS, at: /^GET \/zen\/go\/v1\/usage 200:usage\.[^.]+\.status$/u },
];

/** Positions whose other native readings are driven by dedicated public-driver tests. */
export const SEPARATELY_READ: readonly Readonly<{ vocabulary: OpenCodeVocabulary<unknown>; reason: string }>[] = [
  { vocabulary: tolerance.OPENCODE_MODEL_INPUT, reason: "a model's inputs are a plain string list; the model-input tests change it beside and in place of OpenCode's" },
  { vocabulary: tolerance.OPENCODE_SHELL_STATUS, reason: "the recording has one exit status; toolOutcome tests the other shell outcomes" },
  { vocabulary: tolerance.OPENCODE_FORM_CONDITION_OPERATOR, reason: "recordings have no field condition; questionFields drives conditional prompts" },
];

/** A reading set's member that can tell one reading from another (`undefined` included). */
export const reading = (vocabulary: OpenCodeVocabulary<unknown>, value: unknown) => JSON.stringify(vocabulary.read(value) ?? null);
