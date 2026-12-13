import { callCodexApplication } from '../applicationCallbacks.js';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { createProviderLifecycleOutput, ProviderTurnNotStartedError } from '@agen-ai/provider-kit';
import type { ProviderRunTurnContext } from '@agen-ai/provider-kit';
import { CodexAppServerRequestError } from '../client.js';
import type { CodexCallWaiters } from '../client/joinedCall.js';
import { codexImageInputUnoffered, CodexUnsupportedError } from '../client/unoffered.js';
import { withCodexDeadline } from '../deadline.js';
import { codexCompletedImageItem } from '../generatedImages.js';
import { codexTurnStartedByReceipt } from '../mapperLifecycle.js';
import { CODEX_SURFACED_REQUEST_METHODS } from '../mapperRequests.js';
import type { CodexMappedMessage, CodexRuntimeMappingContext } from '../mapperTypes.js';
import { codexRecord, codexTurnId, isCodexAppServerNotification, isCodexAppServerRequest, isCodexAppServerResponse, type CodexAppServerInboundMessage, type CodexJsonObject } from '../protocol.js';
import { CODEX_TOKEN_USAGE_METHOD, type CodexTokenUsage } from '../usage.js';
import { mapCodexTurnInput } from '../turnInput.js';
import { codexRunInputCapability } from '../inputCapability.js';
import { codexConfigurationUnreadWarning, codexCredentialStoresWarning, codexUnrestoredSettingWarning } from '../session/nativeSettings.js';
import { codexPlanReturnWarnings, returnCodexThreadFromPlan } from '../session/settingsRestore.js';
import { createCodexDecryptionNotice } from '../session/unrestoredSettings.js';
import type { CodexNativeSessionResources, CodexNativeTurnState, CodexTurnDependencies, CodexTurnCoordinator, CodexTurnRequests } from './contracts.js';
import { createCodexTurnArrival } from './arrival.js';
import { codexErrorEnd, codexTurnFlush } from './flush.js';
import type { CodexTurnEnd } from './publicationQueue.js';
import { createCodexStructuredOutputSelection } from './structuredOutput.js';
import { CodexTurnMappingError } from './mappingError.js';
import { createCodexRequestResolution } from './resolution.js';
import { createCodexTurnStartOrdering } from './startDiagnostics.js';
import { createCodexStartAbort } from './teardown.js';
import { createCodexTurnUsageDelivery } from './usageDelivery.js';

function turnParams(
  input: ProviderRunTurnContext,
  settings: CodexJsonObject,
  threadId: string,
  nativeInput: readonly CodexJsonObject[],
): CodexJsonObject {
  return {
    threadId,
    input: [...nativeInput],
    cwd: input.workingDirectory,
    ...settings,
    ...(input.output === undefined ? {} : { outputSchema: codexRecord(input.output.schema) }),
  };
}

function ownTurnBoundary(message: CodexAppServerInboundMessage, threadId: string, method?: 'turn/started' | 'turn/completed'): string | undefined {
  if (!isCodexAppServerNotification(message) || (method ? message.method !== method
    : message.method !== 'turn/started' && message.method !== 'turn/completed')) return undefined;
  const params = codexRecord(message.params);
  return params.threadId === threadId ? codexTurnId(params) : undefined;
}

const isTurnTerminal = (terminal: CodexMappedMessage['terminal']) => Boolean(terminal) && terminal !== 'waiting_for_request';

export function createCodexTurnExecution(options: CodexTurnDependencies & {
  readonly materialization: CodexNativeSessionResources;
  readonly control: CodexNativeTurnState;
  /** Codex gets the interrupt for a native turn the application stopped reading before its terminal. */
  readonly abandonTurn: (turnStart: Promise<string | null>) => void;
  readonly requests: Pick<CodexTurnRequests,
    'publication' | 'mapMessageForTurn' | 'startFromReceipt' | 'withdrawOpenRequests' | 'findPendingRequest' | 'deliverResponse'
  >;
  readonly usage: CodexTokenUsage;
}): Pick<CodexTurnCoordinator, 'runTurn' | 'resolveRequest'> {
  const materialization = options.materialization;
  const control = options.control;
  const requests = options.requests;
  const settings = materialization.observations.settings;
  const now = options.now;
  const unattributedThreads = new Set<string>();
  const operations: Pick<CodexTurnCoordinator, 'runTurn' | 'resolveRequest'> = {
    async *runTurn(
      input: ProviderRunTurnContext,
      preparationSignal: AbortSignal,
      waiters: CodexCallWaiters<'turn'>,
      onAdmitted: () => void,
    ): AsyncIterable<AgentProviderOutput> {
      const usage = createCodexTurnUsageDelivery(options.usage, () => ({
        sessionId: input.sessionId, turnId: input.turnId, occurredAt: now().toISOString(),
      }));
      let providerTurnId: string | null = null;
      let nativeTurn: Promise<string | null> | null = null;
      let mapContext: (() => CodexRuntimeMappingContext) | null = null;
      let startFromReceipt: (() => CodexMappedMessage['events']) | null = null;
      let turnStarted = false;
      let terminal = false;
      let mappingFailed = false;
      let flushed = false;
      let returnedFromPlan = false;
      let abandoned = false;
      let abortSnapshot: Promise<number> | undefined;
      let drainAccepted: (() => AsyncIterable<AgentProviderOutput>) | undefined;
      let decryption: ReturnType<typeof createCodexDecryptionNotice> | null = null;
      /** Passphrase attempts that began while the turn ran warn it before what it publishes next. */
      const decryptionNotice = () => decryption === null || mapContext === null ? [] : decryption(mapContext());
      const returnFromPlan = () => {
        returnedFromPlan = true;
        return returnCodexThreadFromPlan(materialization, options.requestTimeoutMs, waiters);
      };
      /** A canceled turn's interrupt waits for nobody to read or return its outputs, only for Codex's receipt. */
      const abandon = () => {
        if (nativeTurn === null || terminal || abandoned) return;
        abandoned = true;
        options.abandonTurn(nativeTurn);
      };
      const onAbort = () => {
        abortSnapshot ??= materialization.client.drainAcceptedMessages();
        void abortSnapshot.then(abandon, abandon);
      };
      /**
       * A turn that leaves without Codex's terminal tears down here, once: a turn Codex's receipt started first
       * publishes that start and what waited for it, then the flush, then the settlement of its usage.
       */
      const flush = (end: CodexTurnEnd) => {
        flushed = true;
        if (mapContext === null || providerTurnId === null) return [];
        const started = turnStarted || startFromReceipt === null ? [] : startFromReceipt();
        usage.abandon(true);
        return [
          ...started,
          ...decryptionNotice(),
          ...codexTurnFlush(requests.publication, end, mapContext(), requests.withdrawOpenRequests(providerTurnId, mapContext)),
          ...usage.deliver({ events: [] }).events,
        ];
      };
      const publish = function* (mapped: CodexMappedMessage): Iterable<AgentProviderOutput> {
        if (isTurnTerminal(mapped.terminal)) {
          terminal = true;
          control.completeNativeTurn(providerTurnId!);
        }
        if (mapped.artifact) {
          if (turnStarted) yield* decryptionNotice();
          yield mapped.artifact;
        }
        for (const output of mapped.events) {
          if (output.event.type === 'turn.started') turnStarted = true;
          else if (turnStarted) yield* decryptionNotice();
          yield output;
        }
        if (mapped.following) yield* publish(mapped.following);
      };
      try {
        if (input.output !== undefined && !options.structuredOutput) {
          throw new CodexTurnMappingError('codex_structured_output_unsupported');
        }
        if (materialization.threadId !== input.providerConversationId) {
          throw new Error(
            "Codex provider session is not materialized for the exact binding.",
          );
        }
        if (materialization.instanceId !== options.instanceId) {
          throw new Error('Codex provider session belongs to another instance.');
        }
        control.beginExecution(input.interactionMode);
        materialization.observations.display.clearProjections();
        const providerThreadId = materialization.threadId;
        if (!providerThreadId) {
          throw new Error("Codex app-server did not return a thread id.");
        }
        const context = (): CodexRuntimeMappingContext => ({
          sessionId: input.sessionId,
          turnId: input.turnId,
          providerThreadId,
          occurredAt: now().toISOString(),
          workingDirectory: input.workingDirectory,
          display: materialization.observations.display,
          unattributedThreads,
        });
        mapContext = context;
        const selectStructuredOutput = createCodexStructuredOutputSelection(input.output, providerThreadId, materialization.observations.display);
        const orderTurnStart = createCodexTurnStartOrdering();
        const mapMessageForTurn = (message: CodexAppServerInboundMessage, providerTurnId: string): CodexMappedMessage => {
          settings.collaboration.observe(message);
          options.usage.observe(message, providerTurnId);
          if (isCodexAppServerNotification(message) && message.method === CODEX_TOKEN_USAGE_METHOD) {
            return usage.deliver({ events: [] });
          }
          return usage.deliver(orderTurnStart(requests.mapMessageForTurn(
            message, providerTurnId, context, selectStructuredOutput(message, providerTurnId))));
        };
        const mapNext = async (message: CodexAppServerInboundMessage, providerTurnId: string, reply: boolean): Promise<CodexMappedMessage> => {
          const image = codexCompletedImageItem(
            message, providerThreadId, providerTurnId, materialization.observations.itemTypes,
            materialization.observations.threads, unattributedThreads);
          if (image) await materialization.observations.generatedImages.load(image, input.turnId);
          const mapped = mapMessageForTurn(message, providerTurnId);
          if (reply) for (const response of mapped.nativeResponses ?? []) materialization.client.sendNativeResponse(response);
          return mapped;
        };
        preparationSignal.throwIfAborted();
        // Codex steers a `turn/start` into a turn still running, so an abandoned turn is waited out first.
        // Once the turn's preparation is canceled, whatever ended a step there is that cancel: the turn never started.
        const canceled = (error: unknown): never => {
          if (!preparationSignal.aborted) throw error;
          throw error instanceof ProviderTurnNotStartedError ? error : new ProviderTurnNotStartedError('canceled', { cause: error });
        };
        await control.previousTurnEnd(preparationSignal).catch(canceled);
        // Codex writes refreshed tokens into its stores; a store read that fails or runs out keeps what was known and says so.
        const storesReread = await withCodexDeadline(options.requestTimeoutMs, (deadline) => materialization.client.refreshCredentialStores(AbortSignal.any([preparationSignal, deadline])))
          .then(() => true, (error: unknown) => {
            if (preparationSignal.aborted) canceled(error);
            materialization.client.reportCredentialStoresNotReread();
            return false;
          });
        const interactionMode = await settings.collaboration.prepare(input.interactionMode,
          (signal) => materialization.client.listCollaborationModes(signal), preparationSignal).catch(canceled);
        const mappedInput = await mapCodexTurnInput({
          references: { kind: 'supported', resolve: materialization.environment.resolveReferences },
          content: input,
          capability: codexRunInputCapability(),
          signal: preparationSignal,
        });
        try {
          await mappedInput.verified.revalidate();
          preparationSignal.throwIfAborted();
          materialization.environment.assertCurrent(preparationSignal);
        } catch (error) {
          mappedInput.verified.dispose();
          throw error;
        }
        const proposal = await settings.turn(interactionMode, preparationSignal).catch(canceled);
        const params = turnParams(input, proposal.params, materialization.threadId, mappedInput.input);
        const unrestored = settings.takeUnrestored();
        const openingUnread = materialization.client.takeOpeningUnread();
        decryption = createCodexDecryptionNotice(materialization.client);
        // The first turn says so when the process's opening went on without Codex's configuration.
        orderTurnStart({ events: [
          ...(openingUnread ? [codexConfigurationUnreadWarning(context())] : []),
          ...(storesReread ? [] : [codexCredentialStoresWarning(context())]),
          ...decryptionNotice(),
          ...unrestored.map((setting) => codexUnrestoredSettingWarning(context(), setting)),
        ] });
        // A stop or close up to here, the clock's included, sends nothing: what the turn took waits for the next request.
        if (preparationSignal.aborted) {
          settings.returnUnrestored(unrestored);
          if (openingUnread) materialization.client.returnOpeningUnread();
          proposal.settle('unsent');
          mappedInput.verified.dispose();
          canceled(preparationSignal.reason);
        }
        let written = false;
        let admitted = false;
        const turnStartAbort = createCodexStartAbort(input.signal, () => written);
        const startupPosition = materialization.client.pendingMessageCount();
        const receipt = materialization.client.startTurn(params, {
          signal: turnStartAbort.signal,
          waiters,
          onProviderExecutionStarted: () => {
            written = true;
            callCodexApplication(() => input.onProviderExecutionStarted?.());
          },
          // The proposal counts as sent only once the session's gate and the client's checks let the frame go.
          onAdmitted: () => {
            admitted = true;
            onAdmitted();
            proposal.sending();
          },
        });
        const turnStartPromise = control.trackStart(receipt);
        nativeTurn = turnStartPromise;
        // Codex's answer settles the proposal; one it answered without naming the turn still took the settings.
        void receipt.then(() => proposal.settle('accepted'),
          (error: unknown) => proposal.settle(error instanceof CodexAppServerRequestError ? 'refused' : admitted ? 'lost' : 'unsent'));
        if (input.signal?.aborted) onAbort();
        else input.signal?.addEventListener('abort', onAbort, { once: true });
        let failedReceipt: { readonly error: unknown } | undefined;
        try {
          providerTurnId = await turnStartPromise;
        } catch (error) {
          settings.returnUnrestored(unrestored);
          failedReceipt = { error };
          const boundary = materialization.client.findPendingMessage(
            (message) => ownTurnBoundary(message, providerThreadId) !== undefined, startupPosition);
          providerTurnId = boundary === undefined ? null : ownTurnBoundary(boundary, providerThreadId) ?? null;
          // A turn Codex named only in its notification is still the session's to end; a success naming none may run unseen.
          const succeeded = await receipt.then(() => true, () => false);
          if (providerTurnId !== null || succeeded) control.adoptStartedTurn(providerTurnId);
        } finally {
          turnStartAbort.cleanup();
          mappedInput.verified.dispose();
        }
        if (!providerTurnId) {
          if (codexImageInputUnoffered(failedReceipt?.error)) {
            throw new CodexUnsupportedError('codex_image_input_unsupported', 'The running Codex does not accept image input.', { cause: failedReceipt?.error });
          }
          throw failedReceipt?.error ?? new Error('Codex app-server turn start did not establish an active turn.');
        }
        const startedTurnId = providerTurnId;
        const reply = failedReceipt === undefined;
        const nativeBoundary = materialization.client.findPendingMessage((message) => ownTurnBoundary(message, providerThreadId) === startedTurnId);
        const startEvidence = reply ? await receipt : (nativeBoundary && isCodexAppServerNotification(nativeBoundary) ? nativeBoundary.params : undefined);
        const started = codexTurnStartedByReceipt(providerThreadId, startEvidence ?? null, context());
        startFromReceipt = () => usage.deliver(orderTurnStart(requests.startFromReceipt(started, startedTurnId, context))).events;

        const arrival = createCodexTurnArrival(providerThreadId, materialization.observations.threads, unattributedThreads);
        const publishMessage = async function* (message: CodexAppServerInboundMessage) {
          if (isCodexAppServerResponse(message)) {
            yield createProviderLifecycleOutput({ type: 'process.error', occurredAt: now().toISOString(),
              message: 'Codex app-server returned an unexpected response.' });
            return;
          }
          const nativeStart = ownTurnBoundary(message, providerThreadId, 'turn/started') === startedTurnId;
          if (!turnStarted && !nativeStart && startFromReceipt) yield* publish({ events: startFromReceipt() });
          if (nativeStart && turnStarted) return;
          const mapped = await mapNext(message, startedTurnId, reply).catch((error: unknown) => {
            mappingFailed = true;
            throw error;
          });
          if (!isTurnTerminal(mapped.terminal)) return yield* publish(mapped);
          const found = mapped.events.findIndex(({ event }) => event.type === 'turn.completed');
          const at = found < 0 ? mapped.events.length : found;
          yield* publish({ ...mapped, events: mapped.events.slice(0, at) });
          const warnings = codexPlanReturnWarnings(context(), await returnFromPlan());
          yield* publish({ events: [...warnings, ...mapped.events.slice(at)] });
        };
        const accept = async function* (message: CodexAppServerInboundMessage) {
          const saturated = !arrival.push(message);
          const ending = ownTurnBoundary(message, providerThreadId, 'turn/completed') === startedTurnId;
          // Codex can wait for an answer before it reports more lineage. Publish the preceding frames first.
          const needsAnswer = isCodexAppServerRequest(message) && CODEX_SURFACED_REQUEST_METHODS.has(message.method);
          for (const admitted of arrival.release(ending || saturated || needsAnswer)) {
            yield* publishMessage(admitted);
            if (terminal) return;
          }
        };
        drainAccepted = async function* () {
          const count = await materialization.client.drainTeardownMessages(abortSnapshot);
          for (let index = 0; index < count; index++) {
            const message = materialization.client.takePendingMessage();
            if (!message) break;
            arrival.push(message);
            if (ownTurnBoundary(message, providerThreadId, 'turn/completed') === startedTurnId) break;
          }
          for (const admitted of arrival.release(true)) {
            // Native completion is still the ingress boundary, but it cannot turn a mapping failure into success.
            if (mappingFailed && ownTurnBoundary(admitted, providerThreadId, 'turn/completed') === startedTurnId) continue;
            try {
              yield* publishMessage(admitted);
            } catch (error) {
              if (!mappingFailed) throw error;
            }
            if (terminal) return;
          }
        };
        if (failedReceipt) throw failedReceipt.error;
        while (!terminal) yield* accept(await materialization.client.readMessage(input.signal));
      } catch (error) {
        if (!terminal) {
          if (!turnStarted && startFromReceipt && providerTurnId !== null) yield* publish({ events: startFromReceipt() });
          if (drainAccepted) yield* drainAccepted();
        }
        if (terminal) return;
        yield* flush(codexErrorEnd(error, input.signal?.aborted ? 'canceled' : 'failed'));
        throw error;
      } finally {
        // A turn the caller canceled, or whose reader left, ends here too; nothing reads what it publishes.
        if (!terminal && !flushed) {
          if (drainAccepted) for await (const _output of drainAccepted()) { /* The reader returned. */ }
          flush({ kind: 'turn', settlement: 'canceled' });
        }
        input.signal?.removeEventListener('abort', onAbort);
        usage.abandon(providerTurnId !== null);
        abandon();
        if (!returnedFromPlan) await returnFromPlan();
        control.finishExecution();
      }
    },
    resolveRequest: createCodexRequestResolution({ materialization, control, requests }),
  };
  return Object.freeze(operations);
}
