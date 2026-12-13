// ------------------------------------------------------------------------------------------------
//                permissionModes.ts - Claude Code's `--help` mode choices as the modes it applies (checklist 7)
// ------------------------------------------------------------------------------------------------
// `--permission-mode` lists some modes under another name than the one Claude applies and reports:
// 2.1.328 lists `manual` in place of `default` and applies it as `default`
// (`function Ck(e){return e==="manual"?"default":e}`), so its answer, its status frames and its init
// report `default`. The catalog offers Claude's choices verbatim; every write the provider sends, and
// every comparison with what Claude reports, uses the mode Claude applies (the SDK's `PermissionMode`).
// tests/permissionModes.test.ts checks this table against the installed Claude Code's own.

/** Each `--help` choice Claude applies under another name, as the installed Claude Code defines it. */
export const CLAUDE_CODE_MODE_ALIASES: Readonly<Record<string, string>> = Object.freeze({ manual: 'default' });

/** The mode Claude applies for `choice`: its runtime name. */
export function claudeCodeAppliedMode(choice: string): string {
  return Object.hasOwn(CLAUDE_CODE_MODE_ALIASES, choice) ? CLAUDE_CODE_MODE_ALIASES[choice]! : choice;
}

/** Whether a mode Claude reports is one the provider reads: one its `--help` choices apply, the catalog's own list (any, when none are known). */
export function claudeCodeReadsMode(mode: string, choices: readonly string[]): boolean {
  return choices.length === 0 || claudeCodeSetsMode(mode, choices);
}

/** Whether one of Claude's own `--help` choices applies `mode`, so the provider can write it back: never when none are known. */
export function claudeCodeSetsMode(mode: string, choices: readonly string[]): boolean {
  return choices.some((choice) => claudeCodeAppliedMode(choice) === mode);
}
