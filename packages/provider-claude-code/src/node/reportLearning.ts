// ------------------------------------------------------------------------------------------------
//                reportLearning.ts - Learning from what a running Claude Code reports it loaded - Dependencies: configuredCredentials
// ------------------------------------------------------------------------------------------------
// Claude's `mcpServerStatus()` report is the authority for its MCP servers, for the fields it carries: it names every server Claude
// loaded, whichever of its loaders found it, with its configuration resolved, but a stdio server's `env`, a WebSocket server's
// configuration and a managed server's projected URL and headers (configurationReport.ts). A Claude Code process that loads MCP
// servers (a session, a native read) holds its stderr until its wait for that report ends, and every release of it classifies the
// process's inputs first (diagnostics.ts, processInputs.ts). One reader (configuredCredentials.ts) also runs as each input arrives,
// over everything that has arrived: once as the read starts, each reply as it settles, and each time a read adds a result to the
// record (a file pass's, or the read before Claude starts', however late it completes), the files replayed from the process's
// record (fileAccess.ts) with no I/O, so nothing that arrived is dropped by a later run and the guard learns it at once. What an
// input not yet arrived decides waits for it, and the process is told while anything waits. Without the status
// reply the provider's own reading of the files stands in, which does not follow every loader, so output protection is incomplete,
// as it is for a field the report leaves out that no file supplies.

import { CLAUDE_CODE_ROTATING_HEADERS_SITE, claudeCodeNeedsHeaderFiles, claudeCodeRotatingHeaders } from './ambient.js';
import {
  readClaudeCodeConfigurationReport, type ClaudeCodeConfigurationQuery, type ClaudeCodeConfigurationReport, type ClaudeCodeReplyOutcome,
  type ClaudeCodeReportedServer, type ClaudeCodeSettingsReport,
} from './configurationReport.js';
import { claudeCodeReportedCredentials } from './configuredCredentials.js';
import type { ClaudeCodeLearnedValue } from './credentialVariables.js';
import type { ClaudeCodeLearningRead } from './learning.js';
import type { ClaudeCodeProcessInputs, ClaudeCodeReplyState } from './processInputs.js';

export type { ClaudeCodeReplyState } from './processInputs.js';

/** Claude Code did not report the MCP servers it loaded: the provider's reading of the files stood in. */
export const CLAUDE_CODE_MCP_STATUS_UNREPORTED = 'claude_code_mcp_status_unreported';
/** Claude's report leaves out, or projects, a field of a server that can carry a credential, and no file supplies it. */
export const CLAUDE_CODE_MCP_FIELDS_UNREPORTED = 'claude_code_mcp_fields_unreported';
/** A process's held stderr reached its bound before Claude's report settled, and left with what was known then. */
export const CLAUDE_CODE_STDERR_HOLD_EXCEEDED = 'claude_code_stderr_hold_exceeded';
/** A process's held stderr left, at the deadline or the bound, while a value still waited for an input not yet arrived. */
export const CLAUDE_CODE_MCP_VALUES_PENDING = 'claude_code_mcp_values_pending';

/** What a report read tells the process it runs for: how its status reply settled, what still waits, and its end. */
export interface ClaudeCodeReportHooks {
  readonly onRawSettings?: (value: unknown) => void;
  readonly status: (outcome: ClaudeCodeReplyOutcome) => void;
  readonly waiting: (state: ClaudeCodeReplyState) => void;
  readonly read: () => void;
}

/**
 * A learning read of the report the running Claude Code (`query`, once it has one) gives, over the process's `inputs`
 * (processInputs.ts). Its file passes (one as it starts, one once the settings reply settles, and the last once both replies have)
 * read the files into the process's record, which the read before Claude starts may already hold. The read's start and every
 * arrival (each reply as it settles, each result the record keeps) classify everything that has arrived, so whatever arrived is
 * classified at once; its waits are the process's until the next arrival. `hooks` hear how the status reply settled, what waits,
 * and the end.
 */
export function claudeCodeReportRead(query: () => ClaudeCodeConfigurationQuery | undefined, inputs: ClaudeCodeProcessInputs,
  hooks: ClaudeCodeReportHooks): ClaudeCodeLearningRead {
  return async (unreadable, locked, learn, wait, trackPolicy) => {
    const running = query();
    if (!running) return [];
    const { record, context } = inputs;
    // Startup and the first pass can start before Claude tells us whether drop-ins matter.
    // Observe failures immediately, but defer charging the budget until we know the sources.
    const policies: Promise<boolean>[] = [];
    const startup = inputs.takeStartupPolicy();
    if (startup) policies.push(startup);
    const collectPolicy = (policy: Promise<boolean>) => { policies.push(policy.catch(() => false)); };
    let servers: readonly ClaudeCodeReportedServer[] | undefined;
    let settings: ClaudeCodeSettingsReport | undefined;
    let [statusSettled, settingsSettled] = [false, false];
    const report = (): ClaudeCodeConfigurationReport => ({ ...settings, ...(servers ? { servers } : {}) });
    const pending = () => (settingsSettled ? {} : { settingsPending: true as const });
    const runs: Promise<unknown>[] = [];
    const take = inputs.begin();
    const classified = () => { runs.push(inputs.classify().catch(() => undefined)); };
    // The native sources settle the decision immediately, apart from a machine gateway command.
    // Only at the caller's deadline may pending files use a previous observation. A complete pass
    // also checks file-only policy, regardless of MCP timing.
    const sources = inputs.settingsRead(wait);
    const checkHeaders = () => {
      const fallback = wait?.reason === 'unfinished';
      if (!settings?.settingsSources && !fallback) return;
      if (claudeCodeRotatingHeaders(sources.files(fallback), settings ?? {}, context.env)) {
        context.onUntraced?.(CLAUDE_CODE_ROTATING_HEADERS_SITE);
      }
    };
    wait?.addEventListener('abort', () => {
      if (wait.reason === 'unfinished') checkHeaders();
    }, { once: true });
    const arrived = () => {
      take(report(), settingsSettled);
      classified();
    };
    // What the record holds already (the read before Claude starts, done or not) is classified at once, and so is each result it adds.
    inputs.watch(hooks.waiting);
    const unlisten = record.listen(classified);
    arrived();
    let last: Promise<readonly ClaudeCodeLearnedValue[]> | undefined;
    const pass = () => {
      // All other untraced sites and fields still require both replies.
      const both = statusSettled && settingsSettled;
      const onSettingsFile = sources.pass(checkHeaders);
      const read = record.record(() => claudeCodeReportedCredentials(report(), { ...context, ...pending(), onUnreadable: unreadable, locked, trackPolicy: collectPolicy,
        onSettingsFile, onRotatingHeaders: context.onUntraced, currentSettingsFiles: () => sources.files(false),
        ...(both ? {} : { onUntraced: undefined, onDiverged: undefined, onFieldsHidden: undefined }) }, learn));
      if (both) last = read;
      runs.push(read.catch(() => undefined));
      return read;
    };
    pass();
    await readClaudeCodeConfigurationReport(running, {
      ...(hooks.onRawSettings && { onRawSettings: hooks.onRawSettings }),
      onStatus: (outcome, reported) => {
        servers = reported;
        statusSettled = true;
        arrived();
        hooks.status(outcome);
      },
      onSettings: (_outcome, reported) => {
        settings = reported;
        settingsSettled = true;
        arrived();
        checkHeaders();
        // The settings reply settles every name Claude expands with, and which stores it names: the files are read with it.
        pass();
      },
    });
    const values = await (last ?? pass());
    unlisten();
    inputs.watch(undefined);
    // Credential classifications are required regardless of which settings sources Claude used.
    for (let index = 0; index < runs.length; index += 1) await runs[index];
    if (claudeCodeNeedsHeaderFiles(settings ?? {})) {
      const completion = Promise.all(policies).then((results) => { if (results.includes(false)) unreadable(); });
      if (trackPolicy) trackPolicy(completion);
      else await completion;
    }
    hooks.read();
    return values;
  };
}
