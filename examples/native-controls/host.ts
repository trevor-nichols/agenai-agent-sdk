// ------------------------------------------------------------------------------------------------
//                host.ts - Review one proposal and run one turn through Agent Host
// ------------------------------------------------------------------------------------------------

import {
  createAgentHost, createInMemoryAgentSessionStore, type AgentHostSessionRecord, type AgentHostTurnHandlers,
} from '@agen-ai/agent-host';
import type { AgentStructuredOutputRequest } from '@agen-ai/agent-protocol';
import type {
  ControlApproval, ControlledProvider, ControlOptions, ControlProposal, ControlReceipt, ControlScope,
} from '@agen-ai/provider-kit';

export type HostExample<P extends string, S, F extends string> = ControlScope & {
  text: string;
  handlers: AgentHostTurnHandlers;
  /** Omit this for a normal Task. Review a separate structured Task with its private schema. */
  output?: AgentStructuredOutputRequest;
  /** Ask the operator about this exact proposal, including scope, sources and expiry. */
  review: (proposal: ControlProposal<P, S, F>, output?: AgentStructuredOutputRequest) => Promise<boolean>;
  /** Retain final evidence even if opening, sending or cleanup throws. */
  record: (receipt: ControlReceipt<P, F>) => void | Promise<void>;
};

export async function runApproved<P extends string, M, S, F extends string>(
  input: HostExample<P, S, F>,
  create: (readApproval: ControlOptions<P>['readApproval']) => ControlledProvider<P, M, S, F>,
  select: (menu: M) => { selection: S; requireBeforeInput: readonly F[] },
  driverConfiguration: Record<string, string> = {},
  verifyBinding?: (record: AgentHostSessionRecord, proposal: ControlProposal<P, S, F>, receipt: ControlReceipt<P, F>) => boolean,
) {
  const { instanceId, sessionId, workingDirectory, text, handlers } = input;
  let approval: ControlApproval<P> | null = null;
  const provider = create(scope => scope.instanceId === instanceId && scope.sessionId === sessionId
    && scope.workingDirectory === workingDirectory ? approval : null);
  // Agent Host saves the binding before openSession resolves. Use a durable store for recovery across processes.
  const store = verifyBinding ? createInMemoryAgentSessionStore() : undefined;
  const host = await createAgentHost({
    ...(store && { store }),
    drivers: [provider.driver],
    instances: [{ instanceId, providerKey: provider.driver.providerKey, driverConfiguration }],
  });
  let readReceipt: (() => ControlReceipt<P, F>) | undefined;
  const cleanupErrors: unknown[] = [];
  async function cleanup(action: () => void | Promise<void>) {
    try { await action(); } catch (error) { cleanupErrors.push(error); }
  }

  async function run() {
    const discovery = await provider.discover({ instanceId, workingDirectory });
    if (discovery.kind !== 'available') throw new Error(discovery.reason.code);
    const prepared = provider.prepare({
      discovery, sessionId, ...(input.output !== undefined && { output: input.output }), ...select(discovery.menu), expiresAtMs: Date.now() + 60_000,
    });
    if (prepared.kind !== 'ready') {
      readReceipt = () => prepared.receipt;
      throw new Error(prepared.reason.code);
    }
    const { launch } = prepared;
    readReceipt = launch.receipt;
    const output = launch.readOutput?.();
    if (await input.review(launch.proposal, output) !== true) {
      launch.revoke();
      throw new Error('Proposal declined');
    }
    // Only the in-memory handle for this proposal can authorize opening and the first send.
    approval = launch.approval;
    const session = await host.openSession({
      instanceId, sessionId, cwd: workingDirectory, configuration: launch.configuration,
      ...(output && launch.proposal.structuredOutput === 'session' && { output }),
    });
    try {
      if (verifyBinding) {
        const record = await store?.load(sessionId);
        if (!record || session.sessionId !== sessionId || record.sessionId !== sessionId || record.instanceId !== instanceId
          || record.providerKey !== launch.proposal.provider || record.workingDirectory !== workingDirectory
          || verifyBinding(record, launch.proposal, launch.receipt()) !== true) {
          throw new Error('Could not verify the saved session binding');
        }
      }
      // Agent Host owns the single reader, including while a private request is pending.
      const turn = await session.run({
        parts: [{ type: 'text', text }], interactionMode: launch.interactionMode,
        ...(output && launch.proposal.structuredOutput === 'turn' && { output }),
      }, handlers);
      return { outcome: turn.outcome, ...(output && { structuredOutput: turn.structuredOutput }), beforeClose: launch.receipt() };
    } finally {
      await cleanup(() => session.close());
    }
  }

  const result = await run().then(value => ({ value }), (error: unknown) => ({ error }));
  approval = null;
  await cleanup(() => host.dispose());
  const final = readReceipt?.();
  if (final) await cleanup(() => input.record(final));
  if ('error' in result) {
    if (!cleanupErrors.length) throw result.error;
    throw new AggregateError([result.error, ...cleanupErrors], 'Run and cleanup failed', { cause: result.error });
  }
  // Keep the turn outcome even if cleanup failed. Retain AgentHostCleanupError.retryCleanup
  // in the owning process for a cleanup-only retry. Never repeat the prompt.
  return { ...result.value, cleanupErrors };
}
