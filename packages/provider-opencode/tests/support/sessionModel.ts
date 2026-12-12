// ------------------------------------------------------------------------------------------------
//                sessionModel.ts - The session-level reference model: what close may send and leave, judged from OpenCode's own trace and state (lifecycle census) - Node test support
// ------------------------------------------------------------------------------------------------

/** One request as the provider handed it to `fetch`, and whether OpenCode listed the root session executing as it did. */
export interface Dispatch {
  readonly index: number;
  readonly method: string;
  readonly path: string;
  readonly body: any;
  /** Close had been asked when the provider dispatched it. */
  readonly afterClose: boolean;
  /** For a setting write after close: whether OpenCode listed the root session executing then. */
  readonly rootActive?: boolean;
  /** OpenCode refused it before applying anything. */
  readonly refused?: boolean;
}

/** The session's agent and model as OpenCode itself holds them, read beside the provider. */
export type Held = Readonly<{ agent?: string; model?: string }>;

export interface PublicResult {
  readonly step: string;
  /** `completed`, `failed`, `canceled`, `accepted`, a typed error's name, or `uncertain` (`ProviderTurnUncertaintyError`). */
  readonly outcome: string;
  /** Close had been asked when the step returned. */
  readonly closeAsked?: boolean;
  /** What OpenCode held as the step was asked, and once it returned. */
  readonly before?: Held;
  readonly after?: Held;
}

export interface SessionRun {
  readonly dispatches: readonly Dispatch[];
  readonly results: readonly PublicResult[];
  /** The session's agent and model as OpenCode reported them before the provider's first write. */
  readonly found: Held;
  /** What OpenCode holds once close returned, as OpenCode itself reports it. */
  readonly final: Held;
  readonly diagnostics: readonly string[];
  readonly closeMs: number;
  readonly deadlineMs: number;
  /** Another client's value of a setting, written to OpenCode after the provider's write of it was refused. */
  readonly peer?: Readonly<{ setting: 'agent' | 'model'; value: string }>;
}

const SETTING = /\/api\/session\/[^/]+\/(agent|model)$/u;
const valueOf = (setting: string, body: any) => (setting === 'agent' ? body?.agent : body?.model?.id);
/** What only close may send once it began: a restore, a withdrawal, an interrupt, a refusal; reads are free. */
function closeWork(dispatch: Dispatch, found: SessionRun['found']): boolean {
  if (dispatch.method === 'GET') return true;
  if (dispatch.method === 'DELETE' && /\/inbox\/[^/]+$|\/form\/[^/]+$/u.test(dispatch.path)) return true;
  if (dispatch.method === 'POST' && /\/interrupt$/u.test(dispatch.path)) return true;
  if (dispatch.method === 'POST' && /\/permission\/[^/]+\/reply$/u.test(dispatch.path)) return dispatch.body?.decision === 'reject';
  const setting = SETTING.exec(dispatch.path)?.[1] as 'agent' | 'model' | undefined;
  return setting !== undefined && valueOf(setting, dispatch.body) === found[setting];
}

/** Every violation the run shows; none for a correct provider. */
export function sessionViolations(run: SessionRun): readonly string[] {
  const violations: string[] = [];
  for (const dispatch of run.dispatches.filter((entry) => entry.afterClose)) {
    if (!closeWork(dispatch, run.found)) violations.push(`sent after close began: ${dispatch.method} ${dispatch.path} ${JSON.stringify(dispatch.body ?? null)}`);
    if (SETTING.test(dispatch.path) && dispatch.rootActive) violations.push(`a restore sent while OpenCode ran the session: ${dispatch.path}`);
  }
  const prompted = run.dispatches.some((entry) => /\/prompt$/u.test(entry.path));
  for (const { step, outcome, closeAsked, before, after } of run.results) {
    if (outcome === 'uncertain' && step.startsWith('turn') && !prompted) violations.push(`${step}: uncertain though no prompt was sent`);
    // The runtime aborts an operation its session's close overtakes, and an aborted operation rejects (its contract).
    if (outcome === 'AgentProviderDelegatedOperationError' && !(step.startsWith('compact') && closeAsked)) violations.push(`${step}: an unsettled result`);
    // A selection's result is what OpenCode holds once it returned, close not yet putting values back.
    if (step.startsWith('select') && !closeAsked && after) {
      if (outcome === 'completed' && after.agent !== 'triage') violations.push(`${step}: completed, yet OpenCode holds ${after.agent}`);
      if (outcome === 'failed' && after.agent !== before?.agent) violations.push(`${step}: failed, yet OpenCode moved to ${after.agent}`);
    }
  }
  // What the provider changed is what OpenCode took from it: a write OpenCode refused changed nothing.
  const changed = (setting: 'agent' | 'model') => run.dispatches.some((entry) => !entry.refused && SETTING.exec(entry.path)?.[1] === setting
    && valueOf(setting, entry.body) !== run.found[setting]);
  const reported = run.diagnostics.some((code) => ['opencode_settings_not_restored', 'opencode_setting_unconfirmed', 'opencode_default_not_restored'].includes(code));
  for (const setting of ['agent', 'model'] as const) {
    if (run.peer?.setting === setting) {
      if (run.final[setting] !== run.peer.value) violations.push(`another client's ${setting} ${run.peer.value} overwritten with ${run.final[setting]}`);
      continue;
    }
    if (changed(setting) && run.final[setting] !== run.found[setting] && !reported) {
      violations.push(`${setting} left at ${run.final[setting]} (found ${run.found[setting]}) and not reported`);
    }
  }
  if (run.closeMs > run.deadlineMs + 1_500) violations.push(`close took ${run.closeMs} ms past its ${run.deadlineMs} ms deadline`);
  return violations;
}
