// ------------------------------------------------------------------------------------------------
//                drive.ts - A replay program through one provider instance's public ports
// ------------------------------------------------------------------------------------------------

import { parseAgentTurnId, type AgentRequest, type AgentRequestResolution } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderSession, createAgentProviderRegistry } from '@agen-ai/agent-runtime';

import type { ReplayProgram } from './program.js';

export interface DriveRecord {
  readonly outputs: AgentProviderOutput[];
  readonly requests: AgentRequest[];
  readonly diagnostics: unknown[];
  readonly errors: unknown[];
  readonly returned: unknown[];
  deadlineHit: boolean;
}

/** A fixed answer for every request kind, independent of any mutation. */
export function fixedAnswer(request: AgentRequest): AgentRequestResolution {
  if (request.requestKind === 'approval') {
    const option = request.options.find((candidate) => candidate.optionId === 'allow-once' || candidate.optionId === 'approve')
      ?? request.options[0]!;
    return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: option.optionId };
  }
  return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers: request.fields.map((field) => {
    switch (field.kind) {
      case 'text': return { fieldId: field.fieldId, kind: 'text', value: 'answer' };
      case 'boolean': return { fieldId: field.fieldId, kind: 'boolean', value: true };
      case 'confirmation': return { fieldId: field.fieldId, kind: 'confirmation', confirmed: true };
      case 'single_select': return { fieldId: field.fieldId, kind: 'single_select', value: field.options[0]!.value };
      case 'multi_select': return { fieldId: field.fieldId, kind: 'multi_select', values: [field.options[0]!.value] };
    }
  }) as never };
}

type Instance = ReturnType<Awaited<ReturnType<typeof createAgentProviderRegistry>>['requireInstance']>;
type Opening = Omit<Parameters<Instance['adapter']['createSession']>[0], 'onBindingCreated' | 'output'>;
type Session = AgentProviderSession;

const STRUCTURED = { kind: 'json_schema', schema: { type: 'object', properties: { capital: { type: 'string' } }, required: ['capital'],
  additionalProperties: false } } as const;

async function configure(session: Session, program: ReplayProgram, record: DriveRecord): Promise<void> {
  if (session.configuration.kind !== 'selectable') return;
  const port = session.configuration;
  for (const selected of program.configuration) {
    const catalog = await port.listConfiguration();
    const field = catalog.fields.find((candidate) => candidate.key === selected.key);
    if (!field) { record.errors.push(new Error(`No ${selected.key} field.`)); continue; }
    const optionId = selected.optionId;
    record.returned.push(await port.applyConfigurationSelection({ selection: {
      key: field.key, expectedCatalogRevision: catalog.revision, expectedFieldRevision: field.revision,
      value: { fieldKind: 'single_select', optionId: optionId as never },
    } as never }));
  }
}

/**
 * Called with every output, after a request it opens is answered; may interrupt the running turn or close the session at
 * that point, and pauses the reader until what it returns settles.
 */
/** `steered`: steering inputs sent to Claude so far in this turn. */
export type DriveActions = Readonly<{ interrupt: () => void; close: () => void; steered: () => number }>;
export type DriveReaction = (output: AgentProviderOutput, actions: DriveActions) => void | Promise<void>;
/** Each turn's actions as soon as the turn starts, before its first output: `ordinal` counts turns from 1. */
export type DriveTurnActions = (actions: DriveActions, ordinal: number) => void;

export async function drive(instance: Instance, opening: Opening, program: ReplayProgram,
  deadlineMs: number, record: DriveRecord, react?: DriveReaction, turnActions?: DriveTurnActions): Promise<void> {
  record.returned.push(await instance.checkReadiness(), await instance.authenticationState?.read());
  const session: Session = await instance.adapter.createSession({
    ...opening, ...(program.structured ? { output: STRUCTURED as never } : {}),
    onBindingCreated: (binding: unknown) => record.returned.push(binding),
  } as never);
  // A mutation that leaves a turn without its settlement is ended by closing the session at the deadline.
  const deadline = setTimeout(() => { record.deadlineHit = true; void session.close({ reason: 'shutdown' }); }, deadlineMs);
  const settle = (promise: Promise<unknown>) => promise.then((value) => { record.returned.push(value); }, (error: unknown) => { record.errors.push(error); });
  try {
    await configure(session, program, record);
    for (const [index, turn] of program.turns.entries()) {
      const turnId = parseAgentTurnId(program.turnId?.(index) ?? `replay-${index + 1}`);
      const pending: Promise<unknown>[] = [];
      let steers = 0;
      let steered = 0;
      const steer = async () => {
        const port = session.steering;
        if (port.kind !== 'supported') return;
        const text = `Steer ${index + 1}.${++steers}`;
        // At a small output capacity the router pauses between reads; the application steers again once it has read.
        // A refusal settles at once, so a steer still pending a moment later was sent to Claude.
        const attempt = async (): Promise<unknown> => {
          const result = Promise.resolve(port.steerTurn({ turnId, parts: [{ type: 'text', text }] }));
          const early = await Promise.race([result, new Promise<'sent'>((resolve) => { setTimeout(resolve, 0, 'sent'); })]);
          if (early === 'sent' || early.status !== 'rejected' || early.error.code !== 'claude_code_steering_unread') {
            steered += 1;
            return result;
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
          return attempt();
        };
        await settle(attempt());
      };
      try {
        const execution = session.startTurn({ turnId, interactionMode: 'default', parts: [{ type: 'text', text: `Replay turn ${index + 1}.` }] });
        if (turn.steers.includes(-1)) pending.push(steer());
        let ordinal = 0;
        const actions = Object.freeze({
          interrupt: () => { if (session.interruption.kind === 'supported') pending.push(settle(Promise.resolve(session.interruption.interruptTurn({ turnId, reason: 'user_requested' })))); },
          close: () => { pending.push(settle(Promise.resolve(session.close({ reason: 'shutdown' })))); },
          steered: () => steered,
        });
        turnActions?.(actions, index + 1);
        for await (const output of execution.outputs) {
          record.outputs.push(output);
          if (output.kind === 'event' && output.event.type === 'request.opened') {
            const request = output.event.payload.request;
            record.requests.push(request);
            const position = ordinal++;
            const answered = turn.interruptAt === position && session.interruption.kind === 'supported'
              ? settle(Promise.resolve(session.interruption.interruptTurn({ turnId, reason: 'user_requested' })))
              : settle(execution.resolveRequest({ resolution: fixedAnswer(request) }));
            pending.push(answered.then(() => Promise.all(turn.steers.filter((at) => at === position).map(() => steer()))));
          }
          await react?.(output, actions);
        }
        await Promise.all(pending);
      } catch (error) {
        record.errors.push(error);
      }
    }
    if (session.configuration.kind === 'selectable' && !record.deadlineHit) record.returned.push(await session.configuration.listConfiguration());
  } finally {
    clearTimeout(deadline);
    await session.close({ reason: 'shutdown' });
  }
}
