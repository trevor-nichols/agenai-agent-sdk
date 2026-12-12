// ------------------------------------------------------------------------------------------------
//                settingsDriver.ts - The session settings controller driven as a provider session drives it, against a scripted OpenCode (rounds 28 and 29)
// ------------------------------------------------------------------------------------------------

import { openCodeBackgroundWrites } from '../../src/node/joinedCalls.js';
import { createOpenCodeSessionSettings } from '../../src/node/sessionSettings.js';
import { OpenCodeTransportError, type OpenCodeRequest } from '../../src/node/transport/client.js';
import { MENUS, SELECTIONS, UNREADABLE, type ConfigurationKey, type Job, type ModelSetting, type ModelValues, type SettingsEvent,
  type SettingsScenario } from './settingsModel.js';

const SESSION = 'ses_enumerated';

/**
 * Runs `scenario` through the real controller as a provider session does: each turn's start (its own cancellable
 * signal), the turn running at OpenCode after its prompt, a plan turn's end, each selection (the configuration taking
 * it once it completes), and close, last. OpenCode gives each request its scenario fate, and the interleaving happens
 * as request `at` arrives, before it is answered, or while the turn runs. While a turn runs a cancellation interrupts
 * the turn and ends it without its plan end, and close settles it before putting values back. A
 * spawned OpenCode answers close's put-back as a server started again, its sessions kept, as OpenCode keeps them; an
 * attached one on the same connection. Returns the timeline the oracle reads, each request's kind, and what close reported.
 */
export async function driveSettings(scenario: SettingsScenario, server: 'spawned' | 'attached') {
  const session: ModelValues = { ...scenario.start };
  const defaults: { agent: string | undefined; model: string } = { agent: 'build', model: 'sol' };
  const events: SettingsEvent[] = [];
  const kinds: ('read' | 'write')[] = [];
  const reported: string[] = [];
  let configuration = new Map(scenario.configuration);
  const settings = createOpenCodeSessionSettings({ nativeSessionId: SESSION, selections: new Map(configuration) });
  const menus: Record<string, readonly string[]> = { ...MENUS };
  const row = (id: string) => ({ ref: `openai/${id}`, providerID: 'openai', id, label: id, variants: menus[id] ?? [], variantsComplete: id in menus });
  const effective = () => ({ agents: [{ id: 'plan', label: 'Plan' }, { id: 'build', label: 'Build' }], models: Object.keys(menus).map(row),
    ...(defaults.agent ? { defaultAgent: defaults.agent } : {}), defaultModel: row(defaults.model) }) as never;
  /** A model value as the oracle names it, its variant after a colon unless OpenCode's default. */
  const named = (model: { id: string; variant?: string }) => (model.variant === undefined || model.variant === 'default' ? model.id : `${model.id}:${model.variant}`);
  let [index, jobs, generation, interleaved, running, closeAsked] = [0, 0, 0, false, false, false];
  let closing: Promise<void> | undefined;
  const asked: Promise<unknown>[] = [];
  const called = (kind: Job, selections?: ReadonlyMap<ConfigurationKey, string>, selected?: Readonly<{ key: ConfigurationKey; reselected: boolean }>) => {
    events.push({ type: 'call', job: jobs, kind, ...(selections ? { selections } : {}), ...(selected ? { selected } : {}) });
    return jobs++;
  };
  const stopRunning = () => {
    if (running) events.push({ type: 'running', running: running = false });
  };

  /** A selection of `key`, as the configuration port passes it: whether it is that field's current option again. */
  const select = async (next: Map<ConfigurationKey, string>, key: ConfigurationKey) => {
    const selected = { key, reselected: (configuration.get(key) ?? 'opencode-default') === next.get(key) };
    const job = called('select', next, selected);
    let resolved = false;
    try {
      resolved = (await settings.select({ client: clientFor(job, 'select'), owner: openCodeBackgroundWrites, effective: effective(),
        selections: next, selected })).length === 0;
      if (resolved) configuration = next;
    } catch { /* refused, unanswered, or after close */ }
    events.push({ type: 'job', job, resolved });
  };
  // As the provider session closes: a put-back OpenCode refuses or never answers still lets the session close.
  const close = () => {
    closeAsked = true;
    events.push({ type: 'close-asked' });
    const job = called('close');
    return settings.close({ owner: openCodeBackgroundWrites, client: async () => {
      stopRunning();
      if (server === 'spawned') generation += 1;
      return clientFor(job, 'close');
    }, effective, report: (code) => { reported.push(code); } }).catch(() => undefined).then(() => { events.push({ type: 'job', job, resolved: true }); });
  };
  const interleave = (op: NonNullable<SettingsScenario['interleaving']>['op'], turn?: AbortController) => {
    // A starting turn's prompt is not yet accepted, so close cancels it too.
    if (op === 'close') {
      closing = close();
      turn?.abort();
    } else if (op === 'abort') {
      events.push({ type: 'stopped' });
      turn?.abort();
    }
    else asked.push(select(new Map(configuration).set('agent', SELECTIONS['select-agent']![1]), 'agent'));
  };

  function clientFor(job: number, kind: Job, turn?: AbortController) {
    const made = generation;
    return { async request<T>(input: OpenCodeRequest): Promise<T | undefined> {
      const at = index++;
      const read = input.method === 'GET';
      // Issued before close began, even when close overtakes it as it arrives.
      const afterClose = closeAsked;
      kinds.push(read ? 'read' : 'write');
      if (!interleaved && scenario.interleaving?.at === at && kind !== 'close') {
        interleaved = true;
        interleave(scenario.interleaving.op, turn);
      }
      const setting: ModelSetting = input.path.endsWith('/agent') ? 'agent' : 'model';
      const body = input.body as { agent?: string; model?: { id: string; variant?: string } } | undefined;
      const written = read ? {} : { setting, value: setting === 'agent' ? String(body!.agent) : named(body!.model!) };
      // A server stopped for a restart answers nothing more on the connection made before it.
      const unsent = input.signal?.aborted === true || made !== generation;
      const fate = unsent ? 'unsent' : scenario.fates.get(at) ?? 'ok';
      events.push({ type: 'request', job, kind: read ? 'read' : 'write', ...written, fate, ...(afterClose ? { afterClose } : {}) });
      if (unsent) throw new DOMException('The request was not sent.', 'AbortError');
      input.dispatched?.();
      if (read) {
        if (fate === 'fail') throw new OpenCodeTransportError('unavailable', input.operation, { status: 503 });
        const agent = session.agent === UNREADABLE ? { id: 'review' } : session.agent;
        const [id, variant = 'default'] = session.model?.split(':') ?? [];
        return { data: { id: SESSION, ...(agent ? { agent } : {}), ...(id ? { model: { providerID: 'openai', id, variant } } : {}) } } as T;
      }
      if (fate === 'refused') throw new OpenCodeTransportError('invalid_request', input.operation, { status: 400, sourceTag: 'InvalidRequestError' });
      if (fate === 'ok' || fate === 'lost-applied') session[setting] = written.value;
      if (fate === 'lost' || fate === 'lost-applied') throw new OpenCodeTransportError('timeout', input.operation);
      return undefined;
    } };
  }

  const turn = async (step: 'turn' | 'plan') => {
    const controller = new AbortController();
    const job = called(step);
    const started = await settings.beginTurn({ client: clientFor(job, step, controller), owner: openCodeBackgroundWrites, effective: effective(),
      interactionMode: step === 'plan' ? 'plan' : 'default', signal: controller.signal }).then(() => true, () => false);
    events.push({ type: 'job', job, resolved: started });
    await Promise.all(asked.splice(0));
    if (started && !closing) {
      // OpenCode runs the turn after its prompt, loading the session's agent and model at each step.
      events.push({ type: 'running', running: running = true });
      const op = !interleaved && scenario.interleaving?.at === 'running' ? scenario.interleaving.op : undefined;
      interleaved ||= op !== undefined;
      // The turn waits for a close that settled it. A cancellation interrupts it and ends the turn there, as the runtime
      // returns a canceled turn's outputs: its plan end never runs, and the next job or close puts plan mode back.
      if (op === 'close') await (closing = close());
      stopRunning();
      if (op === 'abort') return;
    }
    if (step === 'plan') {
      const end = called('end');
      const { restored } = await settings.endPlanTurn({ client: clientFor(end, 'end'), owner: openCodeBackgroundWrites, effective: effective() });
      events.push({ type: 'job', job: end, resolved: restored });
    }
  };

  for (const step of scenario.steps) {
    if (closing) break;
    if (step === 'default-changes') events.push({ type: 'defaults', agent: defaults.agent = defaults.agent === 'build' ? 'review' : 'build' });
    else if (step === 'default-unread') events.push({ type: 'defaults', agent: defaults.agent = undefined });
    else if (step === 'other-client') events.push({ type: 'other-client', value: session.agent = 'other' });
    else if (step === 'other-client-plan') events.push({ type: 'other-client', value: session.agent = 'plan' });
    else if (step === 'menu-drops') events.push({ type: 'menu', model: 'terra', variants: menus.terra = ['high'] });
    else if (step === 'turn' || step === 'plan') await turn(step);
    else await select(new Map(configuration).set(...SELECTIONS[step]!), SELECTIONS[step]![0]);
    await Promise.all(asked.splice(0));
  }
  closing ??= close();
  await closing;
  await Promise.all(asked.splice(0));
  return { events, kinds, reported, final: session };
}
