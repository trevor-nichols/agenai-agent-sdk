// ------------------------------------------------------------------------------------------------
//                plans.ts - TodoWrite and Task* inputs as turn.plan.updated steps (C4)
// ------------------------------------------------------------------------------------------------
// Claude Code 2.1.328 ships neither tool to SDK sessions (the recording's ToolSearch found none); older
// and future versions that do send them keep working from their documented input shapes.

import { AGENT_PROTOCOL_COLLECTION_MAX_LENGTH, type AgentPlanStep } from '@agen-ai/agent-protocol';

import type { ClaudeCodeDraft } from '../credentials.js';
import { displayTextOr } from '../displayText.js';
import { ClaudeCodeProviderError } from '../errors.js';
import { nativeArray, nativeRecord, nativeString, type NativeRecord } from '../sdk/contracts.js';

type Step = Omit<ClaudeCodeDraft<AgentPlanStep>, 'stepId'> & { readonly stepId: string };
export type ClaudeCodePlanTasks = Map<string, Step>;

const STATUS: Readonly<Record<string, AgentPlanStep['status']>> = Object.freeze({
  pending: 'pending', in_progress: 'in_progress', completed: 'completed', deleted: 'canceled', cancelled: 'canceled',
});

// The SDK's TaskUpdate names Claude's numeric task id. Evicting a step does not reuse that id.
const taskOrdinals = new WeakMap<ClaudeCodePlanTasks, number>();
const settled = (step: Step) => step.status === 'completed' || step.status === 'canceled';

function setStep(tasks: ClaudeCodePlanTasks, step: Step): boolean {
  if (!tasks.has(step.stepId) && tasks.size >= AGENT_PROTOCOL_COLLECTION_MAX_LENGTH) {
    const finished = tasks.values().find(settled);
    if (finished) tasks.delete(finished.stepId);
    else if (settled(step)) return false;
    else throw new ClaudeCodeProviderError('claude_code_plan_capacity_exceeded', 'Claude Code reported more live plan tasks than the protocol supports.');
  }
  tasks.set(step.stepId, step);
  return true;
}

/** The plan after this tool call, or undefined when the call does not change it. */
export function claudeCodePlanSteps(tasks: ClaudeCodePlanTasks, tool: string, input: NativeRecord): readonly Step[] | undefined {
  if (tool === 'TodoWrite') {
    tasks.clear();
    nativeArray(input.todos).forEach((entry, index) => {
      const todo = nativeRecord(entry);
      const stepId = `todo-${index + 1}`;
      setStep(tasks, {
        stepId, text: displayTextOr(nativeString(todo.content), 'plan.step', `Step ${index + 1}`),
        status: STATUS[nativeString(todo.status) ?? ''] ?? 'pending',
      });
    });
  } else if (tool === 'TaskCreate') {
    const ordinal = (taskOrdinals.get(tasks) ?? 0) + 1;
    taskOrdinals.set(tasks, ordinal);
    const stepId = `task-${ordinal}`;
    setStep(tasks, { stepId, text: displayTextOr(nativeString(input.subject) ?? nativeString(input.description), 'plan.step', 'Task'), status: 'pending' });
  } else if (tool === 'TaskUpdate') {
    const taskId = nativeString(input.taskId) ?? String(input.taskId);
    const stepId = `task-${taskId}`;
    const existing = tasks.get(stepId);
    const status = STATUS[nativeString(input.status) ?? ''];
    if (!existing && !status) return undefined;
    // A step Claude does not rename keeps the text it was published with; only Claude's own subject is displayed.
    const subject = nativeString(input.subject);
    if (!setStep(tasks, {
      stepId, text: subject === undefined && existing ? existing.text : displayTextOr(subject, 'plan.step', 'Task'),
      status: status ?? existing?.status ?? 'pending',
    })) return undefined;
  } else {
    return undefined;
  }
  return [...tasks.values()];
}
