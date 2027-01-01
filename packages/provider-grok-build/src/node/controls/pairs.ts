// ------------------------------------------------------------------------------------------------
//                pairs.ts - Ordered Grok discovery, Trial readback and session setting changes
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import type { AcpClient, AcpRequestOptions } from '@agen-ai/acp-transport';
import { ControlError } from '@agen-ai/provider-kit';

import { grokBuildSourceLists, type GrokBuildControlMenu } from '../../controlTypes.js';
import { GROK_BUILD_MODELS_LIST_METHOD, GROK_BUILD_SESSIONS_LIST_METHOD } from '../acpExtensions.js';
import { GROK_BUILD_REQUEST_TIMEOUT_MS } from '../constants.js';
import { recordGrokBuildValue as record } from '../nativeShape.js';
import { GROK_BUILD_SESSION_INFO_METHOD } from '../sessionBranch.js';
import {
  assertGrokBuildSessionScope, createGrokBuildTurnCountCheck, readGrokBuildIdleInfo, readGrokBuildSessionHeaders, verifyGrokBuildAuth,
} from './ownership.js';
import { assertGrokBuildControlMode } from './permission.js';
import { matchesGrokMenu, probeGrokBuildPairs } from './probePairs.js';
import { createThresholdProbe, matchesGrokBuildThreshold } from './sessionClaims.js';
import type { GrokBuildControlRuntime } from './runtime.js';
import { grokBuildSettingReaders, type GrokModelList, type GrokSessionOptions } from './settings.js';

export function createGrokBuildPairs(control: GrokBuildControlRuntime) {
  const { workingDirectory, execution } = control;
  // Take the freshness snapshot before either native process can create its session.
  const readInstructions = control.launch.beginInstructions?.(control.reservationId);
  const phase = execution ? 'open' : 'discover';
  const read = grokBuildSettingReaders(control.safe, phase);
  const consistentTurnCount = createGrokBuildTurnCountCheck();
  const observer = execution?.observer;
  const choice = execution?.selection;
  const threshold = choice?.autoCompactThresholdPercent;
  const probe = !execution && control.launch.autoCompactThresholdPercent !== undefined ? createThresholdProbe() : undefined;
  const row = control.menu?.models.find(model => model.id === choice?.model);
  const selected = row?.efforts.find(option => option.id === choice?.effort);
  const expected = choice?.effort === undefined ? row?.inherited : selected;
  const effortId = choice?.effort ?? row?.inherited?.effort;

  let startupCatalog: GrokModelList | undefined;
  let catalog: GrokModelList | undefined;
  let configuration: GrokSessionOptions | undefined;
  let original: GrokSessionOptions | undefined;
  let openingEffort: string | undefined;
  let client: AcpClient | undefined;
  let menu: GrokBuildControlMenu | undefined;
  let timeoutMs = GROK_BUILD_REQUEST_TIMEOUT_MS;
  let openingTurns: number | undefined;
  let revision = 0;
  let checked: number | undefined;
  let failed: ControlError | undefined;
  let opening = true;
  // Discovery needs session/new or the pending setter reply to interpret a
  // selection. The ownership gate bounds the number and size of early frames.
  let pendingHeaders: { source: string; value: unknown }[] | undefined = choice ? undefined : [];

  function sessionChoices(): { modelId?: string; reasoningEffort?: string } {
    if (!choice) return {};
    if (!expected || !row) throw new ControlError('incomplete', 'open');
    return { modelId: row.id, ...(selected && { reasoningEffort: selected.value }) };
  }

  function sent() {
    if (!observer || !row) return;
    observer.sent('model', 'session/new._meta.modelId', row.id);
    if (selected) observer.sent('effortValue', 'session/new._meta.reasoningEffort', selected.value);
  }

  function state() {
    if (failed) throw failed;
    if (!configuration) throw new ControlError('incomplete', phase);
    return configuration;
  }

  function check() {
    const current = state();
    if (choice && (current.model.current !== choice.model || current.effort?.current !== effortId)) {
      throw new ControlError('mismatch', phase);
    }
    // A refresh supersedes the pre-input idle read. After dispatch compare the values and retain any conflict.
    if (!control.sent() && checked !== undefined && revision !== checked) throw new ControlError('stale', 'send');
  }

  function assertSessionHeader(value: unknown) {
    if (!control.sent() && !consistentTurnCount(value)) {
      control.invalidate();
      throw new ControlError('mismatch', execution && !opening ? 'send' : phase);
    }
    assertGrokBuildControlMode(value, control);
  }

  function checkedHeaders(method: string, values: Readonly<Record<string, unknown>>) {
    const headers = readGrokBuildSessionHeaders(control, method, values);
    for (const header of headers) assertSessionHeader(header);
    return headers;
  }

  function takePendingHeaders() {
    const headers = pendingHeaders;
    pendingHeaders = undefined;
    return headers;
  }

  function created(value: unknown) {
    if (original) throw new ControlError('reused', phase);
    assertSessionHeader(value);
    if (threshold !== undefined && !matchesGrokBuildThreshold(value, threshold)) {
      control.invalidate('autoCompactThresholdPercent');
      throw new ControlError('mismatch', phase, 'autoCompactThresholdPercent');
    }
    const claims = read.opening(value);
    probe?.observe(claims.current.model.current, value);
    if (choice && claims.effortValue !== undefined && claims.effortValue !== row?.efforts.find(option => option.id === effortId)?.value) {
      throw new ControlError('mismatch', phase, 'effort');
    }
    openingEffort = claims.effortValue;
    for (const header of takePendingHeaders() ?? []) assertSelection(header.value, header.source, claims.current);
    original = configuration = claims.current;
  }

  function assertSelection(value: unknown, source: string, current = configuration) {
    const model = choice?.model ?? current?.model.current;
    const effort = choice ? effortId : current?.effort?.current;
    if (!model) throw new ControlError('incomplete', phase, 'model');
    probe?.observe(model, value);
    try {
      // Full idle reads emit their own paired sampling and threshold facts.
      if (source !== GROK_BUILD_SESSION_INFO_METHOD && threshold !== undefined && !matchesGrokBuildThreshold(value, threshold)) {
        throw new ControlError('mismatch', phase, 'autoCompactThresholdPercent');
      }
      const claim = read.selection(value, model, effort, source === GROK_BUILD_SESSIONS_LIST_METHOD ? 'roster' : 'sparse');
      if (claim === undefined) return;
      // Discovery has no ID-to-value mapping until the first models/list reply.
      if (!catalog && !choice) {
        if (openingEffort !== undefined && openingEffort !== claim) throw new ControlError('mismatch', phase, 'effort');
        openingEffort = claim;
        return;
      }
      const active = choice ? row : catalog?.models.find(option => option.id === model);
      if (active?.efforts.find(option => option.id === effort)?.value !== claim) throw new ControlError('mismatch', phase, 'effort');
    } catch (error) {
      failed = error instanceof ControlError ? error : new ControlError('invalid', phase);
      const name = failed.reason.field;
      const field = name === 'model' || name === 'effort' || name === 'autoCompactThresholdPercent' ? name : undefined;
      // Notifications can arrive while the opening catalog read is pending.
      // Record a conflict only once the corresponding opening facts exist.
      const receipt = observer?.receipt();
      const beforeInputOnly = source === GROK_BUILD_SESSIONS_LIST_METHOD
        || Object.values(grokBuildSourceLists).some(method => source === method)
        || (source === GROK_BUILD_MODELS_LIST_METHOD && field === 'autoCompactThresholdPercent');
      const canReport = beforeInputOnly ? receipt?.cleanup === 'pending' : receipt?.cleanup !== 'confirmed';
      if (field && receipt && receipt.send !== 'refused' && canReport && (source === GROK_BUILD_SESSION_INFO_METHOD
        || receipt.observations.some(fact => fact.kind === 'reported' && fact.field === 'samplingModel'))) {
        observer?.conflict(field, source);
      }
      control.invalidate(field);
      // Once sent, withhold further grants but leave the reader running through settlement.
      if (!control.sent()) throw failed;
    }
  }

  function assertListHeader(value: unknown, method: string) {
    assertSessionHeader(value);
    assertSelection(value, method);
  }

  function assertIdleClaims(info: unknown, envelope: unknown) {
    if (envelope !== info) {
      assertSessionHeader(envelope);
      assertSelection(envelope, GROK_BUILD_SESSION_INFO_METHOD);
    }
    assertSessionHeader(info);
    assertSelection(info, GROK_BUILD_SESSION_INFO_METHOD);
  }

  function reportOptions(source: 'configOptions' | 'config_option_update', current: GrokSessionOptions) {
    observer?.reported('model', source, current.model.current);
    if (current.effort) observer?.reported('effort', source, current.effort.current);
    else if (effortId !== undefined) observer?.conflict('effort', source);
  }

  function update(method: string, params: unknown) {
    const values = record(params);
    const event = record(values.update);
    const headers = checkedHeaders(method, values);
    recordUpdate(method, values, event, headers.length > 0);
    // Keep native refresh evidence even when another claim in the same frame disagrees.
    if (method === '_x.ai/session/prompt_complete') return;
    // Grok can announce the model and effort before returning the option list.
    if (pendingHeaders) {
      for (const value of headers) pendingHeaders.push({ source: method, value });
      return;
    }
    for (const header of headers) {
      if (failed) return;
      assertSelection(header, method);
    }
  }

  function recordUpdate(
    method: string, values: Readonly<Record<string, unknown>>, event: Readonly<Record<string, unknown>>, sessionScoped: boolean,
  ) {
    const source = method === '_x.ai/models/update' ? method : event.sessionUpdate;
    if (source !== '_x.ai/models/update' && source !== 'model_changed' && source !== 'config_option_update') return;
    if (failed || (!original && source !== '_x.ai/models/update')) return;
    revision++;
    let conflict: 'model' | 'effort' = 'model';
    try {
      if (source === '_x.ai/models/update') {
        if (!catalog) {
          // Hold one bounded snapshot, requiring every early refresh to agree.
          const next = read.startupCatalog(values);
          if (sessionScoped || (startupCatalog && !isDeepStrictEqual(startupCatalog, next))) {
            throw new ControlError('stale', phase, 'model');
          }
          startupCatalog = next;
          return;
        }
        const next = read.catalog(values);
        if (!isDeepStrictEqual(catalog.models, next.models)
          || (sessionScoped && !pendingHeaders && next.current !== state().model.current)) {
          throw new ControlError('stale', phase, 'model');
        }
      } else if (source === 'config_option_update') {
        // The setter reply supplies the comparison target for in-flight events.
        if (pendingHeaders) return;
        const next = read.config(event.configOptions);
        if (!opening) reportOptions(source, next);
        if (isDeepStrictEqual(configuration?.model, next.model)) conflict = 'effort';
        if (!isDeepStrictEqual(configuration, next)) throw new ControlError('mismatch', phase);
        configuration = next;
      } else if (!pendingHeaders) {
        const current = state();
        const model = read.identifier(event.model_id);
        const raw = event.reasoning_effort;
        const effort = raw === undefined ? undefined : read.identifier(raw);
        const active = catalog?.models.find(option => option.id === model) ?? (row?.id === model ? row : undefined);
        const mapped = active?.efforts.find(option => option.value === effort);
        const id = mapped?.id ?? effort;
        if (!opening) {
          observer?.reported('model', source, model);
          if (id !== undefined) observer?.reported('effort', source, id);
        }
        if (model === current.model.current) conflict = 'effort';
        // During discovery only the first catalog can map a native effort value to an ID.
        // The scoped header still goes through assertSelection, which retains that value.
        const deferEffort = sessionScoped && !choice && !catalog;
        if (model !== current.model.current || (!deferEffort && id !== undefined && id !== current.effort?.current)) {
          throw new ControlError('mismatch', phase);
        }
      }
    } catch (error) {
      failed = error instanceof ControlError ? error : new ControlError('invalid', phase);
      if (!opening && observer) observer.conflict(conflict, source);
      control.invalidate();
    }
  }

  function requestOptions(signal?: AbortSignal): AcpRequestOptions {
    return {
      timeoutMs, signal,
      onBeforeWrite() {
        signal?.throwIfAborted();
        control.check();
        check();
      },
    };
  }

  function nativeSessionId() {
    const id = control.nativeSessionId;
    if (!id) throw new ControlError('incomplete', phase, 'reservationId');
    return id;
  }

  async function select(configId: 'model' | 'reasoning_effort', value: string, signal: AbortSignal) {
    let reply: GrokSessionOptions | undefined;
    const options = requestOptions(signal);
    await client!.request('session/set_config_option', { sessionId: nativeSessionId(), configId, value }, {
      ...options,
      onBeforeWrite(context) {
        options.onBeforeWrite?.(context);
        probe?.begin();
        pendingHeaders = [];
      },
      onResponseReceived(response) {
        const headers = takePendingHeaders();
        if (!headers || response.kind !== 'result' || failed) return;
        // Commit synchronously before the reader delivers any following notification.
        try {
          assertGrokBuildSessionScope(control, response.result);
          assertSessionHeader(response.result);
          const next = read.config(record(response.result).configOptions);
          assertSelection(response.result, 'session/set_config_option', next);
          for (const header of headers) {
            const update = record(header.value);
            if (update.sessionUpdate === 'config_option_update' && !isDeepStrictEqual(read.config(update.configOptions), next)) {
              throw new ControlError('mismatch', phase);
            }
            assertSelection(header.value, header.source, next);
          }
          reply = configuration = next;
        } catch (error) { failed = error instanceof ControlError ? error : new ControlError('invalid', phase); }
      },
    });
    control.check();
    if (!reply || !isDeepStrictEqual(state(), reply)) throw new ControlError('uncertain', phase);
  }

  async function readIdle(signal?: AbortSignal) {
    const sessionId = nativeSessionId();
    const value = await client!.request(GROK_BUILD_SESSION_INFO_METHOD, { sessionId }, requestOptions(signal));
    signal?.throwIfAborted();
    control.check();
    check();
    const info = readGrokBuildIdleInfo(value, sessionId, workingDirectory, control.assignment ? 'sessionIdentity' : 'reservationId');
    assertIdleClaims(info, value);
    const current = read.sampling(info, value);
    if (execution) reportSampling(current);
    // Unlike sparse notifications, complete idle reads must also agree on presence.
    if (openingTurns !== current.turns) throw new ControlError('stale', execution ? 'send' : phase);
    return current;
  }

  async function settleDiscovery(signal: AbortSignal) {
    const before = revision;
    const first = await readIdle(signal);
    if (revision === before) return first;
    // Matching post-ack updates may cross the first read. Validate both
    // observations and require a quiet second read. Never repeat the setter.
    const refreshed = revision;
    const second = await readIdle(signal);
    const { autoCompactThresholdPercent: beforeThreshold, ...prior } = first;
    const { autoCompactThresholdPercent: afterThreshold, ...settled } = second;
    if (revision !== refreshed || !isDeepStrictEqual(prior, settled)) throw new ControlError('stale', phase);
    // Missing or unstable optional evidence withholds only this setting.
    return beforeThreshold === afterThreshold ? second : settled;
  }

  async function readCatalog(signal: AbortSignal) {
    // The next frame in this same read can be a catalog refresh. Compare it with
    // the reply at intake, before any promise continuation gets a chance to run.
    await client!.request(GROK_BUILD_MODELS_LIST_METHOD, {}, {
      ...requestOptions(signal),
      onResponseReceived(response) {
        if (response.kind !== 'result') return;
        try {
          const headers = checkedHeaders(GROK_BUILD_MODELS_LIST_METHOD, record(response.result));
          for (const header of headers) assertSelection(header, GROK_BUILD_MODELS_LIST_METHOD);
          catalog = read.catalog(response.result);
          if (startupCatalog && !isDeepStrictEqual(startupCatalog, catalog)) throw new ControlError('stale', phase, 'model');
          startupCatalog = undefined;
        } catch (error) { failed = error instanceof ControlError ? error : new ControlError('invalid', phase); }
      },
    });
    signal.throwIfAborted();
    control.check();
    if (failed) throw failed;
    if (!catalog) throw new ControlError('incomplete', phase);
    return catalog;
  }

  function reportSampling(actual: ReturnType<typeof read.sampling>) {
    observer!.reported('samplingModel', GROK_BUILD_SESSION_INFO_METHOD, actual.model);
    if (threshold !== undefined) {
      const observed = actual.autoCompactThresholdPercent;
      if (observed === undefined) observer!.conflict('autoCompactThresholdPercent', GROK_BUILD_SESSION_INFO_METHOD);
      else observer!.reported('autoCompactThresholdPercent', GROK_BUILD_SESSION_INFO_METHOD, observed);
      if (observed !== threshold) {
        throw new ControlError(observed === undefined ? 'incomplete' : 'mismatch', opening ? 'open' : 'send', 'autoCompactThresholdPercent');
      }
    }
    if (actual.resolvedModelId) observer!.reported('resolvedModelId', GROK_BUILD_SESSION_INFO_METHOD, actual.resolvedModelId);
    if (actual.model !== expected?.samplingModel) throw new ControlError('mismatch', phase, 'samplingModel');
  }

  function nativeEffort(list: GrokModelList, current: GrokSessionOptions) {
    if (!current.effort) return undefined;
    const model = list.models.find(entry => entry.id === current.model.current);
    const effort = model?.efforts.find(entry => entry.id === current.effort?.current);
    if (!effort) throw new ControlError('mismatch', opening ? phase : 'send', 'effort');
    return effort.value;
  }

  function confirmInstructions() {
    if (!readInstructions) return;
    const source = 'prompt_context.json';
    function reject(cause: unknown): never {
      const code = cause instanceof ControlError ? cause.reason.code : 'unavailable';
      failed = new ControlError(code, opening ? phase : 'send', 'instructionFiles');
      if (code === 'mismatch') observer?.conflict('instructionFiles', source);
      throw failed;
    }
    let recheck: () => void;
    try { recheck = readInstructions(nativeSessionId()); }
    catch (error) { return reject(error); }
    observer?.reported('instructionFiles', source, 'registered');
    control.guard(() => {
      if (control.sent() || !control.canClose()) return;
      if (failed) throw failed;
      try { recheck(); }
      catch (error) { reject(error); }
    });
  }

  async function open(
    active: AcpClient, info: Readonly<Record<string, unknown>>, options: AcpRequestOptions,
    envelope: unknown = info, resident?: Readonly<Record<string, unknown>>,
  ) {
    if (client) throw new ControlError('reused', phase);
    client = active;
    timeoutMs = Math.min(options.timeoutMs ?? timeoutMs, timeoutMs);
    const budget = AbortSignal.timeout(GROK_BUILD_REQUEST_TIMEOUT_MS);
    const signal = options.signal ? AbortSignal.any([options.signal, budget]) : budget;
    const first = state();
    if (execution) reportOptions('configOptions', first);
    check();
    assertIdleClaims(info, envelope);
    const initial = read.sampling(info, envelope);
    openingTurns = initial.turns;
    if (execution) reportSampling(initial);
    if (control.assignment) assertListHeader(resident, GROK_BUILD_SESSIONS_LIST_METHOD);
    if (execution) confirmInstructions();
    const fresh = await readCatalog(signal);
    if (fresh.current !== first.model.current) throw new ControlError('mismatch', phase, 'model');
    const effort = nativeEffort(fresh, first);
    if (openingEffort !== undefined && effort !== openingEffort) {
      throw new ControlError('mismatch', phase, 'effort');
    }
    if (execution) {
      if (!control.menu || !matchesGrokMenu(control.menu, fresh, first)) {
        throw new ControlError('stale', 'open', 'model');
      }
      check();
    } else {
      menu = await probeGrokBuildPairs({
        catalog: fresh, state, original: initial, permissionModes: control.launch.permissionModes,
        launchOptions: control.launch.launchOptions, toolIds: control.launch.toolIds, denyRules: control.launch.denyRules,
        includedToolIds: control.launch.includedToolIds,
        autoCompactThresholdPercent: control.launch.autoCompactThresholdPercent,
        select: (key, value) => select(key, value, signal), idle: () => settleDiscovery(signal),
      });
      // Native model switches can rewrite the discovery context. Pin it after
      // probing finishes. A Trial never switches away from its approved pair.
      confirmInstructions();
    }
    if (control.launch.verifySources) {
      await control.launch.verifySources(active, nativeSessionId(), requestOptions(signal), phase, assertListHeader);
      control.check();
      check();
    }
    signal.throwIfAborted();
    opening = false;
  }

  async function verifyIdle(signal?: AbortSignal) {
    if (!client || !catalog || opening || !execution || checked !== undefined) throw new ControlError('invalid', 'send');
    check();
    checked = revision;
    await verifyGrokBuildAuth(client, control, signal, timeoutMs);
    check();
    if (control.assignment) {
      assertListHeader(await control.assignment.verifyRoster(client, requestOptions(signal)), GROK_BUILD_SESSIONS_LIST_METHOD);
    }
    if (control.launch.verifySources) {
      await control.launch.verifySources(client, nativeSessionId(), requestOptions(signal), 'send', assertListHeader);
    }
    await readIdle(signal);
    check();
    control.guard(check);
  }

  return {
    sessionChoices, sent, created, open, update, verifyIdle, check,
    menu(): GrokBuildControlMenu {
      if (!menu || opening || failed) throw new ControlError('incomplete', 'discover');
      if (probe) {
        const models = menu.models.map(model => {
          if (!probe.contradicted(model.id)) return model;
          const { autoCompactThresholdPercent: _withheld, ...remaining } = model;
          return Object.freeze(remaining);
        });
        return Object.freeze({ ...menu, models: Object.freeze(models) });
      }
      return menu;
    },
  };
}
