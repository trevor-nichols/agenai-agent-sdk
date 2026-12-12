// ------------------------------------------------------------------------------------------------
//                configurationPort.ts - A session's configuration: its catalog, and each selection once OpenCode applied it - Dependencies: sessionOwner, sessionSettings
// ------------------------------------------------------------------------------------------------

import type { AgentSessionConfiguration, AgentSessionId } from '@agen-ai/agent-protocol';
import type { AgentProviderOperationResult, AgentSessionConfigurationControl } from '@agen-ai/agent-runtime';
import { createProviderRuntimeEvent } from '@agen-ai/provider-kit';

import { observeOpenCodeApplication } from './applicationCallbacks.js';
import {
  applyOpenCodeConfigurationSelection,
  createOpenCodeConfigurationCatalog,
  OPENCODE_DEFAULT_OPTION_ID,
  OPENCODE_MODEL_CONFIGURATION_KEY,
  OPENCODE_VARIANT_CONFIGURATION_KEY,
  openCodeSelectedValue,
  openCodeSessionSelections,
  openCodeVariantOffered,
  type OpenCodeConfigurationKey,
} from './configurationCatalog.js';
import type { OpenCodeDisplay } from './displayText.js';
import type { OpenCodeEffectiveSettings } from './effectiveSettings.js';
import { nativeRecord } from './events/types.js';
import { openCodeCallerWait, OpenCodeWriteCallers } from './joinedCalls.js';
import type { OpenCodeMaterializationRuntime } from './materializationRuntime.js';
import type { OpenCodeSessionOwner } from './sessionOwner.js';
import { openCodeRefusedSelection, OpenCodeSessionSettingsError, type OpenCodeSessionSettings } from './sessionSettings.js';
import { OPENCODE_SESSION_STOPPED, openCodeStopCaused } from './sessionStop.js';
import { OPENCODE_UNREADABLE } from './settingOwnership.js';
import { OPENCODE_SETTING_UNAPPLIED, openCodeSettingNoticePayload, parseOpenCodeSessionState } from './settingReports.js';
import { createOpenCodeTurnPublication } from './turnPublication.js';
import { openCodeOmissionNotices, openCodeOmissionPublished, openCodeOmissionWarning } from './variantOmissions.js';

const NOT_APPLIED = 'OpenCode did not apply the selected setting; the session keeps its previous configuration.';
const NOT_OFFERED = 'OpenCode does not list the selected variant for the model it would be written to; the session keeps its previous configuration.';

/** A selection whose admission could not read the live session: OpenCode's reason, content-free, nothing written. */
function unread(failure: unknown): AgentProviderOperationResult {
  const reason = (failure as { reasonCode?: unknown } | undefined)?.reasonCode;
  return { status: 'failed', error: { code: typeof reason === 'string' && /^[a-z0-9_]{1,120}$/u.test(reason) ? reason : 'opencode_session_record_unreadable',
    message: 'OpenCode\'s session could not be read to admit the selected variant; the session keeps its previous configuration.',
    category: 'provider', recovery: { kind: 'none' } } };
}

export function createOpenCodeConfigurationPort(input: Readonly<{
  configuration: { current: AgentSessionConfiguration };
  owner: OpenCodeSessionOwner;
  settings: OpenCodeSessionSettings;
  runtime: OpenCodeMaterializationRuntime;
  display: OpenCodeDisplay;
  effective: () => OpenCodeEffectiveSettings | undefined;
  nativeSessionId: string;
  sessionId: AgentSessionId;
  now: () => Date;
  assertOpen: () => void;
  warn?: (reasonCode: string) => void;
}>): AgentSessionConfigurationControl {
  const { configuration, owner, settings, display } = input;
  const follows = () => openCodeSelectedValue(openCodeSessionSelections(configuration.current), OPENCODE_MODEL_CONFIGURATION_KEY) === undefined;
  /**
   * Under OpenCode default for the model, the model the live session's record holds now, `provider/model`, read under a read
   * reservation from the server already running, which it never starts: none when the record holds none; `null`, unknown,
   * when no server runs or the model is reported in no readable form; or the read's failure.
   */
  const live = async (signal?: AbortSignal): Promise<Readonly<{ held: string | null | undefined }> | Readonly<{ failure: unknown }>> => {
    const running = input.runtime.current();
    try {
      running?.assertAlive();
    } catch {
      return { held: null };
    }
    if (!running) return { held: null };
    const reservation = owner.reserve('read', signal);
    try {
      const answer = await running.client.request({ operation: 'session.get', method: 'GET', signal: reservation.signal,
        path: `/api/session/${encodeURIComponent(input.nativeSessionId)}` });
      if (typeof (nativeRecord(nativeRecord(answer)?.data) ?? nativeRecord(answer))?.id !== 'string') {
        return { failure: new OpenCodeSessionSettingsError('opencode_session_record_unreadable') };
      }
      const { model } = parseOpenCodeSessionState(answer);
      return { held: model === OPENCODE_UNREADABLE ? null : model && `${model.providerID}/${model.id}` };
    } catch (failure) {
      return { failure };
    } finally {
      reservation.release();
    }
  };
  const listed = (held: string | null | undefined) => ({ display, effective: input.effective(), configuration: configuration.current,
    ...(held === undefined ? {} : { held }) });

  return {
    kind: 'selectable',
    listConfiguration(list) {
      input.assertOpen();
      if (!follows()) return createOpenCodeConfigurationCatalog(listed(undefined));
      return openCodeCallerWait(live(list?.signal).then((read) => createOpenCodeConfigurationCatalog(listed('held' in read ? read.held : null))),
        list?.signal);
    },
    /** Completed only once OpenCode applied the value to its session. Reserved as it is asked, before the application's callback. */
    async applyConfigurationSelection(selection) {
      const reservation = owner.reserve('selection', selection.signal);
      const callers = new OpenCodeWriteCallers();
      callers.include(input.runtime.cleanupWrites);
      const leave = callers.wait();
      const { key, value } = selection.selection;
      const omissions = settings.omissions();
      let [next, read] = [undefined as AgentSessionConfiguration | undefined, undefined as OpenCodeEffectiveSettings | undefined];
      /**
       * The receipt with the selection's own omissions, while its caller still waits for it; each warning in its fixed form
       * where the display refuses it, so a receipt is never lost to its warning. None is told until the receipt is handed over.
       */
      const receipt = (result: AgentProviderOperationResult): AgentProviderOperationResult => {
        if (selection.signal?.aborted) return result;
        const pending = omissions.pending();
        const publication = createOpenCodeTurnPublication(display);
        const outputs = openCodeOmissionNotices(pending, () => createOpenCodeConfigurationCatalog({ display, effective: read ?? input.effective(),
          configuration: next ?? configuration.current })).flatMap((notice, index) => {
          const output = openCodeOmissionWarning(createProviderRuntimeEvent({ context: { sessionId: input.sessionId }, occurredAt: input.now().toISOString(),
            event: { type: 'runtime.warning', payload: openCodeSettingNoticePayload(notice) } }), omissions, pending[index]!);
          return publication.publish([output]).map((shown) => openCodeOmissionPublished(output, shown));
        });
        return outputs.length === 0 ? result : { ...result, outputs };
      };
      /** Once close began nothing more is written, so a selection that ended then (at any stage before its write) was not applied. */
      const stopped = (error: unknown) => {
        const own = error instanceof OpenCodeSessionSettingsError ? error.reasonCode : undefined;
        return own === 'opencode_session_closed' || (!owner.isOpen() && (own === undefined || openCodeStopCaused(error))) ? OPENCODE_SESSION_STOPPED : own;
      };
      const failed = (code: string) => receipt({ status: 'failed', error: { code, message: code === 'opencode_variant_not_offered' ? NOT_OFFERED : NOT_APPLIED,
        category: 'provider', recovery: { kind: 'none' } } });
      const work = async (): Promise<AgentProviderOperationResult> => {
        try {
          next = applyOpenCodeConfigurationSelection(configuration.current, selection.selection, display, input.effective());
          void observeOpenCodeApplication(selection.onProviderExecutionStarted, input.warn);
          if (key === OPENCODE_VARIANT_CONFIGURATION_KEY && follows() && value.fieldKind === 'single_select' && value.optionId !== OPENCODE_DEFAULT_OPTION_ID) {
            // A concrete variant is admitted against the live session's model; its write reads that model again and decides once more.
            const admitted = await live(reservation.signal);
            if ('failure' in admitted) return stopped(admitted.failure) === OPENCODE_SESSION_STOPPED ? failed(OPENCODE_SESSION_STOPPED) : receipt(unread(admitted.failure));
            if (!openCodeVariantOffered(listed(admitted.held), value.optionId)) return failed('opencode_variant_not_offered');
          }
          const owned = await owner.acquire(reservation);
          read = await owned.refreshSettings(reservation.signal);
          const previous = openCodeSessionSelections(configuration.current).get(key as OpenCodeConfigurationKey) ?? OPENCODE_DEFAULT_OPTION_ID;
          const unapplied = await settings.select({ client: owner.gated(reservation, owned.client), selections: openCodeSessionSelections(next),
            effective: read, signal: reservation.signal, owner: callers, omitted: omissions.sink,
            selected: { key: key as OpenCodeConfigurationKey, reselected: value.fieldKind === 'single_select' && value.optionId === previous } });
          if (unapplied.length > 0) return receipt({ status: 'failed', error: { ...OPENCODE_SETTING_UNAPPLIED, category: 'provider', recovery: { kind: 'none' } } });
          // The configuration shows a selection once OpenCode accepted it, never while it may still refuse it.
          configuration.current = next;
        } catch (error) {
          const refusal = openCodeRefusedSelection(error);
          if (refusal) return receipt(refusal);
          const reason = stopped(error);
          if (reason === undefined) throw error;
          return failed(reason);
        } finally {
          reservation.release();
        }
        return receipt({ status: 'completed' });
      };
      return openCodeCallerWait(work(), selection.signal, undefined, leave);
    },
  };
}
