// ------------------------------------------------------------------------------------------------
//                settingOwnership.ts - One session setting as the provider knows it: the member's intent, what it found, what OpenCode holds by its writes
// ------------------------------------------------------------------------------------------------

import type { OpenCodeWriteOwner } from './joinedCalls.js';
import { OpenCodeTransportError, type OpenCodeHttpClient } from './transport/client.js';

/** OpenCode's literal for a model's own default variant. */
export const OPENCODE_DEFAULT_VARIANT = 'default';

export interface OpenCodeModelRef {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

/** The session settings the provider may write: OpenCode's agent and its model with variant. */
export interface OpenCodeSessionValues {
  readonly agent?: string;
  readonly model?: OpenCodeModelRef;
}

export type OpenCodeSetting = keyof OpenCodeSessionValues;
export type OpenCodeSettingValue = NonNullable<OpenCodeSessionValues[OpenCodeSetting]>;

/**
 * OpenCode's agent, provider and model ids are plain strings: 2.2.5 types `Agent.ID`, `Provider.ID` and `Model.Ref`'s
 * `id` and `variant` as `string`, and stores and reports any it accepted (`révision`) as written. The one rule by which
 * its catalogs and a session's read-back both read them; what the Agent Protocol carries as an option id is the
 * catalog's own bound.
 */
export const openCodeSettingId = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/**
 * A setting OpenCode reports in a form that is no id (an agent that is not a string, a model without its ids): what the
 * session holds is unknown, so it is never written back and never replaced by OpenCode's default.
 */
export const OPENCODE_UNREADABLE: unique symbol = Symbol('opencode.setting.unreadable');
export type OpenCodeUnreadable = typeof OPENCODE_UNREADABLE;

export function sameOpenCodeModel(left: OpenCodeModelRef | undefined, right: OpenCodeModelRef | undefined): boolean {
  return left?.providerID === right?.providerID && left?.id === right?.id
    && (left?.variant ?? OPENCODE_DEFAULT_VARIANT) === (right?.variant ?? OPENCODE_DEFAULT_VARIANT);
}

export function sameOpenCodeSetting(setting: OpenCodeSetting, left: unknown, right: unknown): boolean {
  if (left === OPENCODE_UNREADABLE || right === OPENCODE_UNREADABLE) return left === right;
  return setting === 'model' ? sameOpenCodeModel(left as OpenCodeModelRef | undefined, right as OpenCodeModelRef | undefined) : left === right;
}

/**
 * One setting of one session as the provider knows it. Every restore is computed from these and OpenCode's report, never
 * from a record of what a write was for.
 */
export interface OpenCodeSettingState {
  /** The member's intent: the last selection OpenCode accepted; none leaves the setting to OpenCode (OpenCode default). */
  choice?: OpenCodeSettingValue;
  /**
   * What the session held when the provider first wrote over it, `value` absent when it held none (OpenCode's own) and
   * `OPENCODE_UNREADABLE` when OpenCode reported it in no readable form: set exactly while the provider holds a value
   * there (`ours` or `sent`).
   */
  found?: Readonly<{ value?: OpenCodeSettingValue | OpenCodeUnreadable }>;
  /** The provider's value, as OpenCode last reported holding it. */
  ours?: OpenCodeSettingValue;
  /** The provider's last write OpenCode has not reported on: it may hold it (an answer lost, or the read after it failed). */
  sent?: OpenCodeSettingValue;
  /**
   * That write, while it is unsettled (`transport/client.ts`): a report that does not show it decides nothing yet, since
   * OpenCode may still apply it.
   */
  owing?: object;
  /** The provider's value it kept because OpenCode's own was unknown, already told. */
  left?: OpenCodeSettingValue;
}

/**
 * OpenCode's report settles what the provider holds: a write it holds is the provider's value; a value it does not hold
 * is no longer the provider's (another client's change, or a write never applied); and the provider's value equal to
 * what it found is no change at all, so nothing goes back. With no value of the provider's left, nothing was found.
 */
export function settleOpenCodeSetting(setting: OpenCodeSetting, state: OpenCodeSettingState, current: unknown): void {
  if (state.sent !== undefined && sameOpenCodeSetting(setting, current, state.sent)) {
    state.ours = state.sent;
    delete state.sent;
  } else if (!state.owing) delete state.sent;
  if (state.ours !== undefined && !sameOpenCodeSetting(setting, current, state.ours)) delete state.ours;
  if (state.ours !== undefined && state.found?.value !== undefined && sameOpenCodeSetting(setting, state.ours, state.found.value)) delete state.ours;
  if (state.ours === undefined && state.sent === undefined) delete state.found;
}

/**
 * What a setting must hold: a value, whatever it holds (`leave`), OpenCode's own, which it did not tell (`unknown`), or
 * what it held before, which OpenCode reported in no readable form (`unreadable`).
 */
export type OpenCodeSettingTarget = Readonly<{ kind: 'value'; value: OpenCodeSettingValue }> | Readonly<{ kind: 'leave' | 'unknown' | 'unreadable' }>;

/**
 * Once settled: the member's choice; else, while the session holds the provider's value, what the provider found, or
 * OpenCode's own value when it found none (OpenCode 2.2.5 cannot clear a setting, so the session holds and follows it),
 * never OpenCode's own in place of a value found unreadable; else whatever it holds, another client's value included.
 */
export function openCodeSettingTarget(state: OpenCodeSettingState, choice: OpenCodeSettingValue | undefined,
  own: OpenCodeSettingValue | undefined): OpenCodeSettingTarget {
  if (choice !== undefined) return { kind: 'value', value: choice };
  if (state.ours === undefined) return { kind: 'leave' };
  if (state.found?.value === OPENCODE_UNREADABLE) return { kind: 'unreadable' };
  const value = state.found?.value ?? own;
  return value === undefined ? { kind: 'unknown' } : { kind: 'value', value };
}

/**
 * OpenCode answered a switch and refused it before applying anything: 2.2.5 validates the payload and the session first
 * (`400`, `401`, `404 SessionNotFoundError`). A `408`, a `429` or a `5xx` says nothing of whether it applied the value.
 */
const refused = (error: unknown): error is OpenCodeTransportError => {
  const status = error instanceof OpenCodeTransportError ? error.diagnostics.status : undefined;
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
};
/** The errors with which OpenCode answered one of the settings writes and refused it, never a read's. */
const REFUSALS = new WeakSet<object>();
/** OpenCode answered the write itself and refused it, before applying anything: it holds what it held. */
export const openCodeWriteRefused = (error: unknown): error is OpenCodeTransportError => refused(error) && REFUSALS.has(error);

const OPERATIONS = Object.freeze({ agent: 'session.switchAgent', model: 'session.switchModel' } as const);

/**
 * One write of `value`, recorded before it is sent, since OpenCode may apply one whose answer never arrives (a reset, its
 * server's exit): it stays `sent` until OpenCode's next report settles it. `signal` stops it before it is sent; once on
 * the wire its job waits for OpenCode's answer, the read-back that `decided` tells of, or its server's exit
 * (`transport/client.ts`), which decide its state, even after a stop or close; the public caller's wait ends at its
 * abort (`sessionSettings.ts`), the write reported as it settles. The
 * record is undone only where OpenCode cannot hold the value: the write never reached the transport (the session's gate
 * or a stop refused it), or OpenCode refused it before applying anything.
 */
export async function writeOpenCodeSetting(input: Readonly<{ client: Pick<OpenCodeHttpClient, 'request'>; path: string; signal?: AbortSignal;
  owner: OpenCodeWriteOwner; setting: OpenCodeSetting; state: OpenCodeSettingState; current: unknown; value: OpenCodeSettingValue; decided?: Promise<unknown>;
  superseded?: () => void; exchanged?: (settled: Promise<void>) => void }>): Promise<void> {
  const { state } = input;
  const before = { sent: state.sent, found: state.found };
  // A write still owed that OpenCode's report does not show is superseded: this one writes over what the session holds.
  const superseded = state.ours === undefined && state.sent !== undefined && !sameOpenCodeSetting(input.setting, input.current, state.sent);
  if ((state.ours === undefined && state.sent === undefined) || superseded) {
    state.found = input.current === undefined ? {} : { value: input.current as OpenCodeSettingValue | OpenCodeUnreadable };
  }
  state.sent = input.value;
  delete state.left;
  let dispatched = false;
  const write = {};
  try {
    input.signal?.throwIfAborted();
    await input.client.request({ operation: OPERATIONS[input.setting], method: 'POST', path: `${input.path}/${input.setting}`, owner: input.owner,
      body: { [input.setting]: input.value }, dispatched: () => { dispatched = true; if (state.owing) input.superseded?.(); state.owing = write; },
      ...(input.decided ? { decided: input.decided } : {}),
      exchanged: (settled) => {
        input.exchanged?.(settled.then(() => undefined));
        void settled.then(() => { if (state.owing === write) delete state.owing; });
      } });
    // Answered: settled, whatever its report then shows.
    if (state.owing === write) delete state.owing;
  } catch (error) {
    if (refused(error)) REFUSALS.add(error);
    if (error instanceof OpenCodeTransportError && error.diagnostics.status !== undefined && state.owing === write) delete state.owing;
    if (!dispatched || refused(error)) {
      if (state.owing === write) delete state.owing;
      if (before.sent === undefined) delete state.sent;
      else state.sent = before.sent;
      if (before.found === undefined) delete state.found;
      else state.found = before.found;
    }
    throw error;
  }
}
