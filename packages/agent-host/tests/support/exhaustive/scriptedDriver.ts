// ------------------------------------------------------------------------------------------------
//                scriptedDriver.ts - The fake provider with the enumerator's scripted ports substituted
// ------------------------------------------------------------------------------------------------

import type { AgentProviderDriver, MaterializedAgentProviderInstance } from "@agen-ai/agent-runtime";
import { createFakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { reached } from "./reach.js";

/**
 * The fake's own instance, which every scripted world changes only through `modify`, the way a provider would ship it.
 * The registry disposes an instance only through its `dispose`, so that is where registry disposal is observed.
 */
export function fakeDriver(options: Parameters<typeof createFakeAgentProvider>[0],
  modify: (instance: MaterializedAgentProviderInstance) => MaterializedAgentProviderInstance) {
  const fake = createFakeAgentProvider(options);
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = modify(await fake.driver.materialize(definition));
    return { ...instance, dispose: () => {
      reached("AgentProviderRegistry.dispose");
      return instance.dispose();
    } };
  } };
  return { fake, driver, definition: fake.definition };
}
