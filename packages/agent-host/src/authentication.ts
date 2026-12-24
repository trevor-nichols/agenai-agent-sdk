// ------------------------------------------------------------------------------------------------
//                authentication.ts - One serialized harness login actor per instance - Dependencies: protocol, runtime
// ------------------------------------------------------------------------------------------------

import type { AgentAuthenticationFlow } from "@agen-ai/agent-protocol";
import { parseAgentProviderTechnicalId, type AgentAuthenticationInput } from "@agen-ai/agent-runtime";

import { CANCELED, createLoginAttempts, type Flow } from "./authenticationAttempts.js";
import { createAuthenticationMachine } from "./authenticationMachine.js";
import { createSignOut } from "./authenticationSignOut.js";
import { hostError } from "./errors.js";
import { startHostTimer } from "./limits.js";
import type { NativeInstance } from "./native/index.js";
import { createSerialQueue, firstFailure } from "./serial.js";
import type { AgentHostAuthenticationState } from "./types.js";

export interface AgentHostAuthenticationController {
  readonly read: (caller?: AbortSignal) => Promise<AgentHostAuthenticationState>;
  readonly start: (flow: AgentAuthenticationFlow, methodId?: string) => Promise<AgentHostAuthenticationState>;
  readonly respond: (flowId: string, input: AgentAuthenticationInput) => Promise<AgentHostAuthenticationState>;
  readonly cancel: (flowId: string) => Promise<AgentHostAuthenticationState>;
  readonly signOut: () => Promise<AgentHostAuthenticationState>;
  readonly watch: (signal?: AbortSignal) => AsyncIterable<AgentHostAuthenticationState>;
  /** A command is settling, or the instance holds a login, a login command or a sign-in fence, so sessions here wait. */
  readonly active: () => boolean;
  /** A sign-out is past its native dispatch and unsettled, or the harness may still be running one: no opening installs. */
  readonly signingOut: () => boolean;
  /** A disposal is queued or running here; it ends every attempt it finds and reports what remains. */
  readonly recovering: () => boolean;
  readonly dispose: () => Promise<void>;
  readonly closeWatchers: () => void;
}

/**
 * The harness performs and stores the login; this actor relays its flow and state, one command at a time. `openings`
 * are the instance's openings and stored resumes in flight, each until it installed, or its rollback, the record's delete or
 * restoring save included, settled.
 */
export function createAgentHostAuthenticationController(input: Readonly<{ native: NativeInstance; timeoutMs: number;
  openings: () => readonly Promise<unknown>[] }>)
  : AgentHostAuthenticationController {
  const { native } = input;
  const { ledger } = native;
  const flows = native.capabilities.authentication.kind === "supported" ? native.capabilities.authentication.flows : [];
  const machine = createAuthenticationMachine({ instanceId: native.instanceId, providerKey: native.capabilities.providerKey, flows });
  const queue = createSerialQueue();
  const login = createLoginAttempts({ native, machine, queue });
  const { attempts, owning } = login;
  let current: Flow | null = null;
  let disposals = 0;

  const running = () => current !== null && machine.relaying()?.id === current.id ? current : null;
  /** Checked before and after joining a previous reader, which may leave a fence as it ends. */
  const refuseFenced = () => { const fenced = ledger.fences("sign_in")[0]; if (fenced !== undefined) throw fenced.cleanup; };
  const refuseRetained = () => { const retained = native.loginFences()[0]; if (retained !== undefined) throw native.loginFence(retained)!.cleanup; };
  /** Sign-in changes wait for native openings to install or roll back, and refuse while a failed one still owns its session. */
  const openingsSettled = async () => {
    await ledger.openingsSettled();
    if (ledger.fences("opening").length > 0) {
      throw hostError("agent_host_session_unsettled", `A failed opening on instance ${native.instanceId} still owns a native session; retry its cleanup first.`);
    }
  };
  const unknownFlow = () => hostError("agent_host_authentication_flow_unknown", "This login flow is no longer active.");
  const unsupported = () => hostError("agent_host_authentication_flow_unsupported",
    "Choose an available login method matching the requested flow.");
  // Bound preflight separately from the user's time to complete a native challenge. The ledger
  // continues to own a late read. Its result can no longer start an attempt after the timeout.
  const selectMethod = async (kind: AgentAuthenticationFlow, methodId?: string) => {
    const controller = new AbortController();
    const stop = startHostTimer(input.timeoutMs, () => controller.abort(
      hostError("agent_host_authentication_failed", "The harness did not return its login methods in time.")));
    try {
      const methods = await native.listLoginMethods(controller.signal);
      if (methods === undefined && methodId === undefined) return { implicit: true };
      const matches = methods?.filter((method) => method.flow === kind) ?? [];
      const implicit = matches.length === 1 ? matches[0] : matches.find((method) => method.defaultForFlow);
      const selected = methodId === undefined ? implicit : matches.find((method) => method.methodId === methodId);
      if (selected === undefined) throw unsupported();
      return { methodId: selected.methodId, implicit: selected === implicit };
    } finally {
      stop();
    }
  };
  const { signOutNatively, confirmSignOut } = createSignOut({ native, machine, queue });
  /** Sign-out commands past their native dispatch and not yet settled. */
  let signOuts = 0;
  /** The login deadline tracks the attempt's owned work, not its published phase: it joins or starts the attempt's ending. */
  const expire = (flow: Flow) => {
    void queue.recover(async () => {
      const attempt = machine.attempt(flow.id);
      if (attempt !== null && (attempt.relaying || attempt.inputs > 0 || attempt.uncertainInput || machine.unresolved(flow.id))) {
        await login.endAttempt(flow, { phase: "expired" }, "timeout");
      }
    }, async () => undefined).catch(() => undefined);
  };

  return Object.freeze({
    active: () => queue.busy() || ledger.busy(["login", "command"]) || ledger.fences("sign_in").length > 0,
    signingOut: () => signOuts > 0 || native.signingOut() !== null,
    recovering: () => disposals > 0,
    async read(caller?: AbortSignal) {
      const generation = machine.generation();
      const account = await native.readSignIn(caller);
      return machine.apply({ kind: "account_read", generation, account });
    },
    start: (kind: AgentAuthenticationFlow, methodId?: string) => queue.run(async () => {
      if (native.signIn === null) throw hostError("agent_host_authentication_unsupported", `Instance ${native.instanceId} offers no harness login.`);
      if (!flows.includes(kind)) throw hostError("agent_host_authentication_flow_unsupported", `Instance ${native.instanceId} does not offer a ${kind} login.`);
      if (methodId !== undefined) {
        try { parseAgentProviderTechnicalId(methodId); } catch { throw unsupported(); }
      }
      const active = machine.relaying();
      if (active !== null) {
        if (active.flow === kind && (methodId === undefined ? active.implicit : methodId === active.methodId)) return machine.state();
        throw hostError("agent_host_authentication_in_progress", "Finish or cancel the active sign-in first.");
      }
      refuseFenced();
      if (current !== null) native.abortLogin(current.id);
      await current?.reader;
      await current?.ending;
      await ledger.commandsSettled();
      refuseFenced();
      await openingsSettled();
      // Resolve once under command serialization. A provider can still reject a method withdrawn at dispatch.
      const selection = await selectMethod(kind, methodId);
      const flow = login.create();
      const expiresAt = new Date(Date.now() + input.timeoutMs).toISOString();
      login.begin(flow, kind, expiresAt, selection.methodId);
      if (current !== null && !owning(current)) attempts.delete(current.id);
      attempts.set(flow.id, flow);
      current = flow;
      const stopDeadline = startHostTimer(input.timeoutMs, () => expire(flow));
      const started = machine.apply({ kind: "login_started", attemptId: flow.id, flow: kind, expiresAt, stopDeadline, ...selection });
      flow.view = machine.attempt(flow.id);
      return started;
    }),
    /**
     * Typed input is admitted only while the attempt is relayed and has no ending or fence, one at a time in the command
     * order: an input queued behind one the harness left unsettled rejects with that input's cleanup owner, unsent.
     */
    respond: (flowId: string, data: AgentAuthenticationInput) => queue.run(async () => {
      const fence = attempts.has(flowId) ? native.loginFence(flowId) : null;
      if (fence !== null) throw fence.cleanup;
      const flow = running();
      if (flow === null || flow.id !== flowId || flow.ended) throw unknownFlow();
      const { interaction } = machine.state();
      if (native.signIn?.respond !== true || interaction?.kind !== "terminal" || !interaction.acceptsInput) {
        throw hostError("agent_host_authentication_input_unsupported", "This sign-in is not waiting for typed input.");
      }
      const sending = login.send(flow, data);
      flow.inputs.add(sending);
      void sending.then(() => flow.inputs.delete(sending), () => flow.inputs.delete(sending));
      return sending;
    }),
    /**
     * Teardown of one attempt: it joins or starts that attempt's ending, which owns work its published phase may no longer
     * show, then the attempt's own typed input in flight, and returns the attempt's state, whatever started after it.
     */
    async cancel(flowId: string) {
      const flow = attempts.get(flowId);
      if (flow === undefined || flow !== current || !owning(flow)) throw unknownFlow();
      const ended = await login.endAttempt(flow, CANCELED, "user_requested");
      if (ended.kind !== "settled") throw login.endingFailure(flow, ended);
      await Promise.allSettled([...flow.inputs]);
      const fence = native.loginFence(flow.id);
      if (fence !== null) throw fence.cleanup;
      return login.result(flow);
    },
    /**
     * A sign-out the harness accepted but has not finished keeps its fence; signing out again confirms it. While it is
     * queued no session opens. It is dispatched past the native openings admitted before it, which roll back rather than
     * install while it runs, and it settles only once they have, each record's delete or restoring save included: the barrier
     * a login waits on before it starts, and the instance's openings in flight.
     */
    signOut: () => queue.run(async () => {
      if (machine.relaying() !== null) throw hostError("agent_host_authentication_in_progress", "Finish or cancel the active sign-in first.");
      if (native.signIn?.signOut !== true) {
        throw hostError("agent_host_authentication_unsupported", `Instance ${native.instanceId} offers no harness sign-out.`);
      }
      refuseRetained();
      if (current !== null) native.abortLogin(current.id);
      await current?.reader;
      await current?.ending;
      refuseRetained();
      current = null;
      machine.apply({ kind: "sign_out_started" });
      signOuts += 1;
      try {
        const signingOut = signOutNatively(true).then((fence) => {
          if (fence !== null) machine.apply({ kind: "sign_out_unconfirmed" });
          return fence;
        }, (error: unknown) => {
          machine.apply({ kind: "sign_out_failed", error });
          throw error;
        });
        await Promise.allSettled([signingOut, ledger.openingsSettled(), ...input.openings()]);
        const fence = await signingOut;
        if (fence !== null) throw fence.cleanup;
        return machine.state();
      } finally {
        signOuts -= 1;
      }
    }),
    watch: (signal?: AbortSignal) => machine.watch(signal),
    /**
     * Teardown: in one tick it joins or starts the ending of every attempt that owns work, joins or starts the confirmation
     * of a sign-out the harness may still run and aborts every live login reader. It joins those endings, not the command
     * queue, so a failed one surfaces at once with its cleanup owner; only then does it join the commands the endings released.
     * Watchers stay open: they end only with the host's whole disposal, which `closeWatchers` reports once it succeeded.
     */
    async dispose() {
      disposals += 1;
      try {
        const endings = firstFailure([...[...attempts.values()].filter(owning).map((flow) => login.endAttempt(flow, CANCELED, "shutdown")
          .then((ended) => { if (ended.kind !== "settled") throw login.endingFailure(flow, ended); })),
        ...(native.signingOut() !== null ? [confirmSignOut()] : [])]);
        native.abortLogins();
        await endings;
        await queue.recover(async () => {}, async () => {
          for (const attemptId of native.loginFences()) await login.recoverAttempt(attemptId);
          if (native.signingOut() !== null) await confirmSignOut();
          refuseFenced();
          await current?.reader;
          refuseFenced();
        });
      } finally {
        disposals -= 1;
      }
    },
    /** Ends every watcher and the attempt's deadline: the host's disposal succeeded, its sessions and registry included. */
    closeWatchers: () => machine.close(),
  });
}
