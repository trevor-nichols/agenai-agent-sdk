// ------------------------------------------------------------------------------------------------
//                coverage.ts - Each world's alphabet, and the events behind every surface the host has
// ------------------------------------------------------------------------------------------------

import { LOGIN_VALUES } from "./loginProvider.js";
import { LOGIN_COMMANDS, LOGIN_PREFIXES } from "./loginWorld.js";
import { STORE_VALUES } from "./sharedStore.js";
import { LOGIN_SUBSET, SHARED_COMMANDS, SHARED_PREFIXES, TURN_SUBSET } from "./sharedWorld.js";
import { TURN_VALUES } from "./turnProvider.js";
import { CALLBACK_VALUES, SAME_TICK, TURN_COMMANDS, TURN_PREFIXES } from "./turnWorld.js";

/** A world's public calls and time events, each native operation's latch with every value it returns, and what it watches. */
export interface Alphabet {
  readonly commands: readonly string[];
  readonly latches: Readonly<Record<string, readonly string[]>>;
  readonly prefixes: readonly string[];
  readonly observes: readonly string[];
}

export const ALPHABETS: Readonly<Record<string, Alphabet>> = {
  login: { commands: LOGIN_COMMANDS, latches: LOGIN_VALUES, prefixes: LOGIN_PREFIXES, observes: ["watch"] },
  turn: { commands: [...TURN_COMMANDS, ...SAME_TICK], latches: { ...TURN_VALUES, ...CALLBACK_VALUES }, prefixes: TURN_PREFIXES, observes: [] },
  shared: { commands: [...new Set([...Object.values(SHARED_COMMANDS).flat(), "retry"])], latches: { ...LOGIN_SUBSET, ...TURN_SUBSET, ...STORE_VALUES },
    prefixes: SHARED_PREFIXES, observes: ["watch"] },
};

/**
 * Events as `world:event`: a public call or time event, `latch=value`, `prefix=<name>` for what every sequence of that
 * prefix does, or `@watch` for the world's continuous watcher.
 */
type Events = readonly string[];
const statuses = (world: string, latch: string) => ALPHABETS[world]!.latches[latch]!.map((value) => `${world}:${latch}=${value}`);

/** Every public method of the host, its sessions, a cleanup owner and the session store. */
export const PUBLIC_EVENTS: Readonly<Record<string, Events>> = {
  "host.openSession": ["shared:open"],
  "host.resumeSession": ["shared:resume"],
  "host.listConfiguration": ["login:catalog", "login:catalog-abort"],
  "host.listAuthenticationMethods": ["login:methods"],
  "host.getAuthentication": ["login:read", "login:read-abort", "login:prefix=readiness"],
  "host.startAuthentication": ["login:start", "shared:login", "shared:prefix=login-turn"],
  "host.respondToAuthentication": ["login:respond", "login:respond#2", "login:reader=completed+respond", "shared:respond"],
  "host.cancelAuthentication": ["login:cancel", "shared:cancel"],
  "host.signOut": ["login:sign_out", "shared:sign_out"],
  "host.watchAuthentication": ["login:@watch", "shared:@watch"],
  "host.dispose": ["login:dispose", "turn:dispose", "shared:dispose"],
  "session.run": ["turn:prefix=started", "turn:prefix=cleanup", "shared:prefix=login-turn", "shared:run"],
  "session.stream": ["turn:prefix=streamed", "turn:consumer=release"],
  "session.interrupt": ["turn:interrupt", "turn:close+interrupt", "turn:interrupt+close"],
  "session.steer": ["turn:steer", "turn:steer+close"],
  "session.branch": ["turn:branch"],
  "session.usage": ["turn:usage"],
  "session.close": ["turn:close", "turn:close+interrupt"],
  "cleanup.retryCleanup": ["login:retry", "turn:retry", "shared:retry"],
  "store.save": statuses("shared", "save"),
  "store.load": ["shared:open", "shared:resume"],
  "store.delete": statuses("shared", "delete"),
};

/** Every native member that reaches the provider or signals it. */
export const NATIVE_EVENTS: Readonly<Record<string, Events>> = {
  closeSession: statuses("turn", "close"),
  endTurn: ["turn:interrupt", "turn:interrupt-deadline", "turn:request-deadline"],
  steer: statuses("turn", "steer"),
  cancelLogin: statuses("login", "cancel"),
  respondLogin: statuses("login", "input"),
  signOut: statuses("login", "sign_out"),
  readCatalog: statuses("login", "catalog"),
  listLoginMethods: ["login:methods", "login:method-deadline"],
  readSignIn: [...statuses("login", "read"), "login:prefix=readiness"],
  openSession: statuses("shared", "open"),
  beginTurn: statuses("turn", "pull"),
  beginLogin: statuses("login", "reader"),
  abortLogins: ["login:dispose"],
  abortLogin: ["login:cancel", "login:start"],
  next: statuses("turn", "pull"),
  stop: ["turn:callback=throw", "turn:consumer=release", "turn:turn_cleanup=throw"],
  resolve: statuses("turn", "resolve"),
};

/** Every provider operation the native module calls. */
export const PROVIDER_EVENTS: Readonly<Record<string, Events>> = {
  "AgentInstanceAuthenticationStatePort.read": statuses("login", "read"),
  "AgentInstanceConfigurationPort.listConfiguration": statuses("login", "catalog"),
  "AgentProviderAuthentication.cancel": statuses("login", "cancel"),
  "AgentProviderAuthentication.listMethods": ["login:methods", "login:method-deadline"],
  "AgentProviderAuthentication.respond": statuses("login", "input"),
  "AgentProviderAuthentication.signOut": statuses("login", "sign_out"),
  "AgentProviderAuthentication.start": statuses("login", "reader"),
  "AgentProviderRegistry.dispose": ["login:dispose", "turn:dispose", "shared:dispose"],
  "AgentProviderRegistry.listInstances": ["login:prefix=waiting", "turn:prefix=started", "shared:prefix=openings"],
  "AgentProviderSession.close": statuses("turn", "close"),
  "AgentProviderSession.startTurn": statuses("turn", "pull"),
  "AgentProviderTurnExecution.resolveRequest": statuses("turn", "resolve"),
  "AgentTurnInterruption.interruptTurn": statuses("turn", "interrupt"),
  "AgentTurnSteering.steerTurn": statuses("turn", "steer"),
  "AgentValidatedProviderAdapter.branchSession": ["turn:branch"],
  "AgentValidatedProviderAdapter.createSession": statuses("shared", "open"),
  "AgentValidatedProviderAdapter.resumeSession": ["shared:resume", "shared:run"],
  "MaterializedAgentProviderInstance.checkReadiness": ["login:prefix=readiness"],
  "unknown.retryCleanup": ["shared:retry"],
};

/** Read by the registry from its own instances with no harness call, so no scripted harness can observe it; its prefixes need it. */
export const UNOBSERVED = new Set(["AgentProviderRegistry.listInstances"]);

/** Each operation's receipt union, as the runtime exports it, and the latch whose values must cover every member. */
export const RECEIPTS: readonly Readonly<{ union: string; member?: string; world: string; latch: string; implicit?: Readonly<Record<string, string>> }>[] = [
  { union: "AgentProviderOperationStatus", world: "login", latch: "input" },
  { union: "AgentProviderOperationStatus", world: "login", latch: "cancel" },
  { union: "AgentProviderOperationStatus", world: "login", latch: "sign_out" },
  { union: "AgentProviderOperationStatus", world: "turn", latch: "interrupt" },
  { union: "AgentTurnSteeringResult", member: "status", world: "turn", latch: "steer" },
  { union: "AgentRequestResolutionResult", member: "status", world: "turn", latch: "resolve" },
  { union: "AgentRequestResolutionResult", member: "requestState", world: "turn", latch: "resolve" },
  { union: "AgentAuthenticationStatus", world: "login", latch: "reader", implicit: { awaiting_user: "every login prefix yields its prompt first" } },
];

/** The outcome shapes beyond each status: receipt outputs, refusals before dispatch, clean ends, aborts, releases and cleanups. */
export const SHAPES: Readonly<Record<string, Events>> = {
  "receipt outputs": ["login:input=completed+progress", "login:cancel=completed+progress", "login:cancel=failed+progress"],
  "newer prompts": ["login:reader=disable", "login:input=completed+prompt"],
  "older prompts": ["login:input=completed+stale"],
  "progress without a terminal prompt": ["login:reader=command", "login:reader=bare"],
  "provider cleanup owner": ["shared:open=cleanup"],
  "provider without interruption": ["turn:prefix=uninterruptible", "turn:prefix=blocked"],
  "parked reopening": ["shared:prefix=parked"],
  "stored resumption": ["shared:prefix=stored"],
  "refusal before dispatch": ["login:reader=completed+respond", "turn:close+interrupt"],
  "clean reader end": ["login:reader=end", "turn:pull=end"],
  "caller read abort": ["login:read-abort", "login:catalog-abort"],
  "request clock": ["turn:request-deadline"],
  "stream release": ["turn:consumer=release"],
  "iterator cleanup held apart": ["login:cleanup=throw", "turn:turn_cleanup=throw"],
  "acknowledgement lost": ["shared:save=lost", "shared:delete=lost"],
};

/** One time event per timer. Discovery and the subsequent challenge use separate clocks with the same limit. */
export const TIMER_EVENTS: Readonly<Record<string, Events>> = {
  "authentication.ts input.timeoutMs": ["login:method-deadline", "login:expire"],
  "requests.ts input.requestTimeoutMs": ["turn:request-deadline"],
  "session.ts context.idleTtlMs": ["turn:idle"],
  "native/endings.ts boundMs": ["turn:interrupt-deadline"],
};

/** Whether `token` names an event, prefix or watcher of its world. */
export function known(token: string): boolean {
  const [world = "", event = ""] = token.split(/:(.*)/su);
  const alphabet = ALPHABETS[world];
  if (alphabet === undefined) return false;
  if (event.startsWith("prefix=")) return alphabet.prefixes.includes(event.slice(7));
  if (event === "@watch") return alphabet.observes.includes("watch");
  const separator = event.indexOf("=");
  if (separator < 0) return alphabet.commands.includes(event);
  return alphabet.latches[event.slice(0, separator)]?.includes(event.slice(separator + 1)) === true;
}
