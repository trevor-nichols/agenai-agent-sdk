// ------------------------------------------------------------------------------------------------
//                settingsReference.ts - Checklist item 7's settings rules for Codex, written from the item, not from the controller - Dependencies: settingsModel
// ------------------------------------------------------------------------------------------------

import { DEFAULT, EFFECTIVE, FOUND, KEYS, type Answer, type Key, type Thread } from './settingsModel.js';

type Route = 'opening' | 'turn' | 'update';
/** The requests that can make Codex hold each setting, and the parameter that carries it. */
const CARRIED: Readonly<Record<Key, Partial<Record<Route, string>>>> = {
  approval_policy: { opening: 'approvalPolicy', turn: 'approvalPolicy', update: 'approvalPolicy' },
  model: { turn: 'model', update: 'model' },
  reasoning_effort: { turn: 'effort', update: 'effort' },
  sandbox_mode: { opening: 'sandbox' },
};
const FOUND_VALUE: Readonly<Record<Key, string>> = { approval_policy: FOUND.approval, model: FOUND.model, reasoning_effort: FOUND.effort, sandbox_mode: FOUND.sandbox };
const lists = (model: string, effort: string) => EFFECTIVE.models.find((entry) => entry.model === model)?.reasoningEfforts.some((entry) => entry.effort === effort) ?? false;
const defaultEffort = (model: string) => EFFECTIVE.models.find((entry) => entry.model === model)?.defaultReasoningEffort?.effort;
const unique = <T>(values: readonly T[]) => [...new Set(values)];

/**
 * Item 7 for Codex, stated on its own terms. It tracks what Codex may hold, learned only from what was sent and how
 * Codex answered, and the member's picks; from those it states what each request must send and what Codex must run:
 *
 * - The member sees their latest pick until Codex answers a request carrying it: accepted, it is the intent; refused,
 *   the intent shows again; lost, it still waits. Picking the intent while nothing carries another value is no pick.
 *   A request carries the pick of each setting it can make Codex hold; a sandbox pick that needs no write rides on any.
 * - A concrete pick is sent on every request that can carry it.
 * - Codex default asks Codex to run what it runs on its own. Codex applies its configured approval policy, model and
 *   sandbox only when a session starts, so that is the found value. Its effort is the thread's own effort while the
 *   model in effect lists it, else that model's default where the session read the configuration it started with,
 *   and unknown on a thread it resumed. Codex derives what it runs from the thread's own effort itself.
 * - A setting Codex may not be running as Codex default asks gets that value written; a write whose answer was lost
 *   may or may not be on the thread, so it is written again until an answer settles it. Unknown, nothing is written.
 * - A sandbox mode, and its return to Codex default, travel only on an opening.
 * - Plan mode: a plan turn sends Codex's plan preset. The plan's closing update, and the close, send the found mode back
 *   while a plan Codex acknowledged may be on the thread; a default turn sends it while any plan may be.
 * - The close returns every setting Codex may hold at a value other than the found one, the sandbox through the found
 *   permission profile.
 * - A cleanup or restore (the plan's closing update, the close) writes only to return what was sent: it never carries a
 *   pick. Only a turn's or an opening's request carries one.
 * - A request that never went to Codex, because a stop or the close came first, is unsent: Codex holds nothing from it,
 *   it is no lost write, and the picks it would have carried still wait.
 * - Once the close begins, nothing but its restore is written: a pick no request that went to Codex carried is
 *   abandoned, and the close reports it not applied.
 */
export function createReferenceModel(opening: 'started' | 'resumed') {
  const intent: Record<Key, string> = { approval_policy: DEFAULT, model: DEFAULT, reasoning_effort: DEFAULT, sandbox_mode: DEFAULT };
  const picked: Partial<Record<Key, string>> = {};
  /** The pick an unanswered request carries, by setting. */
  const inFlight: Partial<Record<Key, string>> = {};
  /** The pick a request carried whose answer was lost, so Codex may hold it. */
  const lostPick: Partial<Record<Key, string>> = {};
  /** Every value Codex may hold for each setting, and whether a write's answer is still unknown. */
  const holds = Object.fromEntries(KEYS.map((key) => [key, { values: [FOUND_VALUE[key]], unsure: false }])) as Record<Key, { values: string[]; unsure: boolean }>;
  /** The modes Codex may hold, and whether Codex accepted a plan that may still be on the thread. */
  let modes = { values: [FOUND.mode], acknowledged: false };

  const shown = (key: Key) => picked[key] ?? intent[key];
  const modelInEffect = () => shown('model') !== DEFAULT ? shown('model') : FOUND.model;
  const ownEffort = (model: string) => lists(model, FOUND.effort) ? FOUND.effort : opening === 'started' ? defaultEffort(model) : undefined;
  /** What Codex default asks Codex to run; undefined when nothing tells it. */
  const codexDefault = (key: Key) => key === 'reasoning_effort' ? ownEffort(modelInEffect()) : FOUND_VALUE[key];
  /** What Codex runs while the thread holds `held`. */
  const runs = (key: Key, held: string) => key === 'reasoning_effort' && held === FOUND.effort ? ownEffort(modelInEffect()) : held;
  const certainlyHolds = (key: Key, value: string) => !holds[key].unsure && holds[key].values.every((held) => held === value);

  /** The value `route` must send for `key`, undefined for none, `wait` when only an opening can send it. */
  const expected = (key: Key, route: Route): string | undefined | 'wait' => {
    const pick = shown(key);
    const carries = CARRIED[key][route] !== undefined;
    let value: string | undefined;
    if (pick !== DEFAULT) {
      if (key === 'sandbox_mode' && !carries && certainlyHolds(key, pick)) return undefined;
      value = pick;
    } else {
      value = codexDefault(key);
      if (value === undefined) return undefined;
      const target = value;
      if (!holds[key].unsure && holds[key].values.every((held) => runs(key, held) === target)) return undefined;
    }
    return carries ? value : key === 'sandbox_mode' ? 'wait' : undefined;
  };
  const sent = (answer: Answer) => answer === 'accepted' || answer === 'refused' || answer === 'unsent' ? answer : 'lost';
  const wrote = (key: Key, value: string, answer: Answer) => {
    if (sent(answer) === 'accepted') holds[key] = { values: [value], unsure: false };
    else if (sent(answer) === 'lost') holds[key] = { values: unique([...holds[key].values, value]), unsure: true };
  };
  const wroteMode = (mode: string, answer: Answer) => {
    if (sent(answer) === 'accepted') modes = { values: [mode], acknowledged: mode === 'plan' };
    else if (sent(answer) === 'lost') modes = { values: unique([...modes.values, mode]), acknowledged: modes.acknowledged };
  };

  return {
    current: shown,
    keepsPlan: () => modes.values.includes('plan'),
    needsOpening: () => picked.sandbox_mode !== undefined && expected('sandbox_mode', 'turn') === 'wait',
    /** What `route` sends: each setting's expected value, the mode a turn or closing update sends, and how answers settle it. */
    request(route: Route, mode?: 'default' | 'plan' | 'return') {
      const params: Record<string, unknown> = {};
      // The plan's closing update carries the collaboration mode alone.
      const settings = (mode === 'return' ? [] : KEYS).map((key) => {
        const value = expected(key, route);
        if (value !== undefined && value !== 'wait') params[CARRIED[key][route]!] = value;
        const rides = key === 'sandbox_mode' ? value !== 'wait' : CARRIED[key][route] !== undefined;
        return { key, value: value === 'wait' ? undefined : value, carried: rides ? picked[key] : undefined };
      });
      for (const { key, carried } of settings) if (carried !== undefined) inFlight[key] = carried;
      const plan = mode === 'plan';
      const returning = (mode === 'default' && modes.values.includes('plan'))
        || (mode === 'return' && modes.acknowledged && modes.values.includes('plan'));
      if (plan) params.collaborationMode = 'plan';
      else if (returning) params.collaborationMode = FOUND.mode;
      // What Codex must run once it accepts this request: each concrete pick, and for Codex default its own value.
      const effortModel = modelInEffect();
      const wants = (['approval_policy', 'model', 'reasoning_effort'] as const).map((key) => [key, shown(key) !== DEFAULT ? shown(key) : codexDefault(key)] as const);
      return {
        params,
        answer(answer: Answer) {
          for (const { key, value, carried } of settings) {
            if (value !== undefined) wrote(key, value, answer);
            if (carried === undefined) continue;
            delete inFlight[key];
            if (sent(answer) === 'unsent') continue;
            if (sent(answer) === 'lost') {
              lostPick[key] = carried;
              continue;
            }
            if (sent(answer) === 'accepted') intent[key] = carried;
            // The carried pick is answered; a later pick equal to the intent, with nothing else in flight, is no pick.
            if (picked[key] === carried) delete picked[key];
            if (picked[key] === intent[key]) delete picked[key];
          }
          if (plan) wroteMode('plan', answer);
          else if (returning) wroteMode(FOUND.mode, answer);
        },
        /** Once Codex accepted the request, the first setting Codex runs otherwise than the member's intent means. */
        ran(thread: Thread): string | undefined {
          const held = { approval_policy: thread.approval, model: thread.model, reasoning_effort: thread.effort };
          for (const [key, want] of wants) {
            const running = key === 'reasoning_effort' && held[key] === FOUND.effort ? ownEffort(effortModel) : held[key];
            if (want !== undefined && running !== want) return `Codex runs ${key}=${running}, which should be ${want}`;
          }
          return undefined;
        },
      };
    },
    select(key: Key, optionId: string) {
      const before = picked[key];
      if (optionId === intent[key] && inFlight[key] === undefined) delete picked[key];
      else picked[key] = optionId;
      if (picked[key] !== before) delete lostPick[key];
    },
    /** The setting whose pick `params`, a cleanup's or the close's, would carry; a pick of the found value is none. */
    carriesPick(params: Readonly<Record<string, unknown>>): Key | undefined {
      return (['approval_policy', 'model', 'reasoning_effort'] as const).find((key) => picked[key] !== undefined
        && picked[key] !== DEFAULT && picked[key] !== FOUND_VALUE[key] && params[CARRIED[key].update!] === picked[key]);
    },
    /** At the close, each pick other than the intent that no request which went to Codex carried: Codex never had it. */
    unapplied: () => KEYS.filter((key) => picked[key] !== undefined && picked[key] !== intent[key] && inFlight[key] === undefined
      && lostPick[key] !== picked[key]),
    /** An opening reported `thread`: Codex certainly holds each setting it did not carry as reported. */
    reported(thread: Thread, carried: ReadonlySet<Key>) {
      const values: Record<Key, string> = { approval_policy: thread.approval, model: thread.model, reasoning_effort: thread.effort, sandbox_mode: thread.sandbox };
      for (const key of KEYS) if (!carried.has(key)) holds[key] = { values: [values[key]], unsure: false };
    },
    /** What a close sends: each setting Codex may hold at another value than the found one, back to it. */
    restoration() {
      const params: Record<string, unknown> = {};
      for (const key of ['approval_policy', 'model', 'reasoning_effort'] as const) {
        if (!certainlyHolds(key, FOUND_VALUE[key])) params[CARRIED[key].update!] = FOUND_VALUE[key];
      }
      if (!certainlyHolds('sandbox_mode', FOUND.sandbox)) params.permissions = FOUND.profile;
      if (modes.acknowledged && modes.values.includes('plan')) params.collaborationMode = FOUND.mode;
      return params;
    },
    /** Codex answered the close's request, which carried `params`. */
    closeAnswered(params: Readonly<Record<string, unknown>>, answer: Answer) {
      for (const key of ['approval_policy', 'model', 'reasoning_effort'] as const) if (params[CARRIED[key].update!] !== undefined) wrote(key, FOUND_VALUE[key], answer);
      if (params.permissions !== undefined) wrote('sandbox_mode', FOUND.sandbox, answer);
      if (params.collaborationMode !== undefined) wroteMode(FOUND.mode, answer);
    },
  };
}
