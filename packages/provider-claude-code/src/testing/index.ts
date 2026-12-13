// ------------------------------------------------------------------------------------------------
//                index.ts - Testing entry: scripted SDK, recorded fixtures and scripted executable
// ------------------------------------------------------------------------------------------------

export { createScriptedClaudeSdk } from './scriptedSdk.js';
export type { ClaudeCodeFixtureEvent, ClaudeCodeSdkFixture, ScriptedClaudeSdk, ScriptedClaudeSdkFixtures, ScriptedClaudeSdkReceived } from './scriptedSdk.js';
export { CLAUDE_CODE_FIXTURE_RELEASE, listClaudeCodeFixtures, loadClaudeCodeCliProbes, loadClaudeCodeFixture } from './fixtures.js';
export { writeScriptedClaudeCodeExecutable } from './scriptedExecutable.js';
export type { ScriptedClaudeCodeExecutableBehavior } from './scriptedExecutable.js';
export { readScriptedClaudeDescendants, readScriptedClaudeLog, SCRIPTED_CLAUDE_STATE_FILE, updateScriptedClaude, writeScriptedClaude } from './scriptedClaude.js';
export type {
  ScriptedClaude, ScriptedClaudeAccount, ScriptedClaudeInvocation, ScriptedClaudeOutcome, ScriptedClaudeScript, ScriptedClaudeState,
  ScriptedClaudeStatusFailure,
} from './scriptedClaude.js';
