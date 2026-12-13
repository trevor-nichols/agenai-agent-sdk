// ------------------------------------------------------------------------------------------------
//                modeController.test.ts - Every interleaving of the mode controller against Claude Code's own state (checklist 4, 7)
// ------------------------------------------------------------------------------------------------
// The reference is written from checklist item 7, not from the controller: support/modeWorld.ts holds
// what Claude Code holds (the mode it applies, renamed aliases and writes that change nothing included)
// and the member's intent (the mode found, each selection Claude applied, each change Claude made
// itself, each mode chosen in Claude's own dialog), and support/modeWorldEvidence.ts what Claude's frames
// have shown: the SDK's setter returns nothing of Claude's reply, so a write is settled by its report,
// a later write's report coming first, an init frame, or its answer when it names the mode Claude
// showed and nothing before it may still report; with none within the grace it is unconfirmed. An
// enumerator explores every order of the families' steps: selections, plan turns, Claude's answers
// (accepted, refused, left unanswered until a grace runs out, or acknowledged only after Claude's own
// change that followed the report), cancels, ends and aborts, Claude's own changes and dialog choices,
// init frames, a held `auto` overtaken, a mode found that the provider cannot write back, a plan prompt
// waiting on the configuration read while the member selects, and close, at every point, including
// while a turn runs after its prompt, after a selection before a plan turn's first write (its change
// unsent: nothing restored for it), and a few microtasks after a setter or a selection is asked, before
// anything settles. After every step the run is finished (Claude answers everything, the graces run
// out, a last init frame comes) and its end state must be:
// - Claude holds the member's intent, unless a release warned (its restore refused, or not shown within
//   the grace), close ended a turn Claude never settled, or a selection Claude applied without a change
//   was unconfirmed (nothing could show it);
// - each release's outcome is what Claude's answers, its frames and the graces make it, and each
//   selection's is what Claude's frames showed it did: applied, refused, overtaken (never reported
//   applied), unconfirmed, or never sent;
// - every write is plan for a plan turn, a mode the member chose, or the member's intent (so a restore
//   never carries a selection that was not sent or not applied); none after close, and none but
//   close's own restore once close began; no setter once its turn was stopped, and no restore for a
//   plan turn whose change never went out; a plan turn starts only over a mode that can be written
//   back; a plan turn's prompt is written only while Claude holds plan, and never refused while Claude
//   shows plan and nothing took it from the turn;
// - the controller's mode (the catalog's) is Claude's own;
// under each report timing (before its answer, right after, or late), each held to item 7 on its own.

import assert from 'node:assert/strict';
import test from 'node:test';

import { POLICIES, runWorld, type Standing, type WorldResult, type WorldStep } from './support/modeWorld.js';

interface Family {
  readonly launches: readonly string[];
  readonly choices: (launch: string) => readonly string[];
  readonly selections: number;
  readonly planTurns: number;
  readonly turns?: number;
  readonly natives?: readonly string[];
  readonly refusals: number;
  readonly close?: boolean;
  /** Each plan turn first enters without writing, so a stop or close can come before its setter. */
  readonly entering?: boolean;
  /** A plan turn may be stopped a few microtasks after asking for its setter, and close may begin a few after a selection is asked. */
  readonly windows?: boolean;
  readonly switching?: boolean;
  /** Whether a grace runs out once in a schedule (default yes). */
  readonly grace?: boolean;
  /** Modes the member may choose in Claude's own dialog while a plan turn runs. */
  readonly dialogs?: readonly string[];
  /** Claude's answers may be acknowledged only after its report, with Claude's own change in between. */
  readonly acks?: boolean;
  /** A plan turn's prompt waits on the configuration read. */
  readonly learning?: boolean;
}
interface Used {
  selections: number; planTurns: number; turns: number; natives: number; dialogs: number; refusals: number; graced: boolean; switched: boolean;
}
type Timers = Parameters<typeof runWorld>[0];

/** The end state item 7 requires of one finished run; an empty list when it holds. */
function wrong(result: WorldResult): string[] {
  const warned = result.outcomes.some((outcome) => outcome === 'refused' || outcome === 'unanswered' || outcome === 'unsent');
  return [
    ...(!warned && !result.abandoned && !result.unknowable && result.mode !== result.intent
      ? [`Claude holds ${result.mode}, the member's intent is ${result.intent}`] : []),
    ...(JSON.stringify(result.outcomes) !== JSON.stringify(result.expected) ? [`outcomes ${JSON.stringify(result.outcomes)}, Claude's answers make ${JSON.stringify(result.expected)}`] : []),
    ...(result.strayRestores > 0 ? [`${result.strayRestores} restore(s) named a mode other than the member's intent`] : []),
    ...(result.unsentRestores > 0 ? [`${result.unsentRestores} restore(s) for a plan turn stopped or closed before its first write`] : []),
    ...(result.closingWrites > 0 ? [`${result.closingWrites} write(s) other than close's own restore after close began`] : []),
    ...(result.lateSetters > 0 ? [`${result.lateSetters} plan setter(s) sent after their turn was stopped`] : []),
    ...(result.wrongPlans > 0 ? [`${result.wrongPlans} plan turn(s) started over a mode that cannot be written back, or refused over one that can`] : []),
    ...result.selections,
    ...(result.afterClose > 0 ? [`${result.afterClose} write(s) after close`] : []),
    ...(result.promptsOutsidePlan > 0 ? ['a plan turn\'s prompt was written outside plan mode'] : []),
    ...(result.promptsRefused > 0 ? ['a plan turn\'s prompt was refused while Claude showed plan mode and nothing had taken it'] : []),
    ...(!result.standing.closing && result.known !== result.mode ? [`the controller reports ${result.known}, Claude holds ${result.mode}`] : []),
  ];
}

/** Checks the finished run of `steps` under every report timing; returns where the unfinished run stands (reports before their answers). */
async function check(t: Timers, launch: string, steps: readonly WorldStep[], family: Family): Promise<Standing> {
  // One at a time: the runs share the test's mocked timers.
  let standing: Standing | undefined;
  for (const policy of POLICIES) {
    const result = await runWorld(t, launch, steps, policy, { drain: true, switching: family.switching, learning: family.learning });
    const found = wrong(result);
    if (found.length > 0) assert.fail(`${launch}, reports ${policy}: ${JSON.stringify(steps)}\n  ${found.join('\n  ')}\n  writes ${JSON.stringify(result.writes)}`);
    standing ??= result.standing;
  }
  return standing!;
}

/** Every schedule of `family` from `launch`, depth first; each prefix is checked. */
async function explore(t: Timers, launch: string, family: Family): Promise<number> {
  let schedules = 0;
  async function extend(steps: WorldStep[], used: Used): Promise<void> {
    schedules += 1;
    if (schedules % 10_000 === 0) process.stdout.write(`${launch}: ${schedules} schedules\n`);
    const standing = await check(t, launch, steps, family);
    const next: [WorldStep, Partial<Used>][] = [];
    if (standing.answerable) {
      next.push([{ do: 'answer', accept: true }, {}]);
      if (family.acks) next.push([{ do: 'answer', accept: true, later: true }, {}]);
      if (used.refusals < family.refusals) next.push([{ do: 'answer', accept: false }, { refusals: used.refusals + 1 }]);
    }
    if (standing.acking) next.push([{ do: 'ack' }, {}]);
    if (standing.waiting) next.push([{ do: 'prompt' }, {}]);
    if (standing.held && !used.switched) next.push([{ do: 'switched' }, { switched: true }]);
    // A selection may also come once close began; the controller must abandon it unsent.
    if (used.selections < family.selections) {
      for (const choice of family.choices(launch)) next.push([{ do: 'select', choice }, { selections: used.selections + 1 }]);
    }
    if (!standing.closing) {
      // A setter, and a turn stopped 0 to 2 microtasks after asking for it (before anything else happens).
      const setters = (plan: Partial<Used>): [WorldStep, Partial<Used>][] => [[{ do: 'plan' }, plan],
        ...(family.windows ? WINDOW.map((stopAfter): [WorldStep, Partial<Used>] => [{ do: 'plan', stopAfter }, plan]) : [])];
      if (!standing.running && used.planTurns < family.planTurns) {
        if (family.entering) next.push([{ do: 'enter' }, { planTurns: used.planTurns + 1 }]);
        else next.push(...setters({ planTurns: used.planTurns + 1 }));
      }
      if (standing.entering) next.push(...setters({}));
      if (!standing.running && used.turns < (family.turns ?? 0)) next.push([{ do: 'turn' }, { turns: used.turns + 1 }]);
      if (family.close) {
        next.push([{ do: 'close', settles: true }, {}]);
        if (standing.dispatched) next.push([{ do: 'close', settles: false }, {}]);
        // A selection asked 0 to 2 microtasks before close begins.
        if (used.selections < family.selections) {
          for (const ticks of family.windows ? WINDOW : [0]) {
            next.push([{ do: 'close', settles: true, queued: family.choices(launch)[0]!, ticks }, { selections: used.selections + 1 }]);
          }
        }
      }
    }
    // An end, a cancel and an abort release the plan turn alike; the runtime's order around them is tested through the real SDK.
    if (standing.running) next.push([{ do: 'release', kind: 'settle' }, {}]);
    if (standing.dispatched && (standing.quiescent || (family.acks && standing.acking)) && used.natives < (family.natives ? 1 : 0)) {
      for (const mode of family.natives!) next.push([{ do: 'native', mode }, { natives: used.natives + 1 }]);
    }
    if (standing.dispatched && standing.quiescent && used.dialogs < (family.dialogs ? 1 : 0)) {
      for (const mode of family.dialogs!) next.push([{ do: 'dialog', mode }, { dialogs: used.dialogs + 1 }]);
    }
    if (family.grace !== false && !used.graced && steps.some((step) => step.do === 'release' || step.do === 'close')) next.push([{ do: 'grace' }, { graced: true }]);
    for (const [step, change] of next) await extend([...steps, step], { ...used, ...change });
  }
  await extend([], { selections: 0, planTurns: 0, turns: 0, natives: 0, dialogs: 0, refusals: 0, graced: false, switched: false });
  return schedules;
}

/** How many microtasks after an ask a stop or close may come. */
const WINDOW = [0, 1, 2] as const;
/** A mode a newer Claude Code might start in, which no `--help` choice of 2.1.328's applies. */
const UNREADABLE = 'future-mode';
const other = (launch: string) => (launch === 'acceptEdits' ? 'auto' : 'acceptEdits');
const FAMILIES: Readonly<Record<string, Family>> = {
  'one selection (plan, another mode, the mode in effect, or `manual`) against one plan turn': {
    launches: ['default', 'acceptEdits', 'auto', 'bypassPermissions', 'dontAsk', 'plan', UNREADABLE],
    choices: (launch) => [...new Set(['plan', other(launch), launch, 'manual'])], selections: 1, planTurns: 1, refusals: 2, entering: true, windows: true,
  },
  'two selections and two plan turns, then a turn without plan mode': {
    launches: ['default'], choices: () => ['manual', 'plan'], selections: 2, planTurns: 2, turns: 1, refusals: 0, grace: false,
  },
  'Claude\'s own changes during a plan turn, and init frames': {
    launches: ['default', 'auto'], choices: () => ['acceptEdits'], selections: 1, planTurns: 1, turns: 1, natives: ['default', 'acceptEdits', 'plan'], refusals: 1,
  },
  'a held `auto` overtaken by a later write, and Claude\'s own change to `auto` after it': {
    launches: ['default'], choices: () => ['auto', 'acceptEdits'], selections: 2, planTurns: 1, refusals: 1, switching: true, natives: ['auto'],
  },
  'close at every point, a running turn settled by Claude or not': {
    launches: ['default', 'plan'], choices: () => ['manual', 'acceptEdits'], selections: 1, planTurns: 1, refusals: 1, close: true, entering: true,
    windows: true,
  },
  'a mode the member chooses in Claude\'s own dialog during a plan turn, a selection, and close': {
    launches: ['default', 'acceptEdits'], choices: () => ['acceptEdits'], selections: 1, planTurns: 1, refusals: 1, close: true,
    dialogs: ['default', 'acceptEdits', 'bypassPermissions'],
  },
  'Claude\'s report before its acknowledgement, and Claude\'s own change in between': {
    launches: ['default'], choices: () => ['acceptEdits', 'plan'], selections: 2, planTurns: 1, refusals: 0, acks: true, natives: ['plan', 'default'],
  },
  'a plan prompt waiting on the configuration read while the member selects': {
    launches: ['default', 'acceptEdits'], choices: () => ['manual', 'plan', 'acceptEdits'], selections: 2, planTurns: 1, refusals: 1, learning: true,
  },
};

for (const [name, family] of Object.entries(FAMILIES)) {
  test(`every interleaving: ${name}`, { timeout: 1_800_000 }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let schedules = 0;
    for (const launch of family.launches) schedules += await explore(t, launch, family);
    t.diagnostic(`${schedules} schedules, each finished and checked under three report timings`);
    assert.ok(schedules > 100);
  });
}
