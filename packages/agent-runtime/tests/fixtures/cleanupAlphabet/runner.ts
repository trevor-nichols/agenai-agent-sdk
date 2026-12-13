// ------------------------------------------------------------------------------------------------
//                runner.ts - The whole cleanup alphabet in a process of its own: every rejection and uncaught error recorded, none ends the run - Dependencies: alphabet, run
// ------------------------------------------------------------------------------------------------

import { mock } from "node:test";

import { expected, scenarios } from "./alphabet.js";
import { LISTENER_ERROR, runAlphabetScenario } from "./run.js";

const uncaught: string[] = [];
process.on("uncaughtException", (error) => { uncaught.push(error instanceof Error ? error.message : String(error)); });
const unobserved: unknown[] = [];
process.on("unhandledRejection", (reason) => { unobserved.push(reason); });

const violations: string[] = [];
const rows = scenarios();
for (const scenario of rows) {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 0 });
  try {
    const [thrown, rejected] = [uncaught.length, unobserved.length];
    for (const violation of await runAlphabetScenario(mock.timers, scenario)) violations.push(`${JSON.stringify(scenario)}: ${violation}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // A throwing listener's error surfaces once, uncaught as an EventTarget's is; no other error does.
    const raised = uncaught.slice(thrown);
    if (raised.some((message) => message !== LISTENER_ERROR) || raised.length !== expected(scenario).uncaught) {
      violations.push(`${JSON.stringify(scenario)}: uncaught ${JSON.stringify(raised)}, the model ${expected(scenario).uncaught} of the listener's`);
    }
    if (unobserved.length > rejected) violations.push(`${JSON.stringify(scenario)}: unobserved rejection ${String(unobserved.at(-1))}`);
  } finally { mock.timers.reset(); }
}
process.stdout.write(`${JSON.stringify({ rows: rows.length, violations })}\n`);
