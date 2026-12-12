// ------------------------------------------------------------------------------------------------
//                index.ts - Scripted Codex and recorded native traffic for tests without Codex
// ------------------------------------------------------------------------------------------------

export { writeScriptedCodexExecutable } from './executable.js';
export { createCodexScriptResponder, createCodexScriptState, type CodexScriptState } from './responder.js';
export {
  CODEX_RECORDED_TURNS,
  CODEX_RECORDED_USER_AGENT,
  placeRecordedTurn,
  type CodexRecordedTurn,
  type CodexRecordedTurnName,
  type CodexScript,
} from './script.js';
export { createScriptedCodexProcess, type ScriptedCodexProcess } from './scriptedProcess.js';
export { createScriptedCodexSpawn, type ScriptedCodexSpawn } from './spawn.js';
export { CODEX_EFFECTIVE_CONFIGURATION } from './fixtures/effectiveConfiguration.js';
