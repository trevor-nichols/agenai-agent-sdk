// ------------------------------------------------------------------------------------------------
//                index.ts - Harness authentication public SPI - Dependencies: authentication modules
// ------------------------------------------------------------------------------------------------

export * from "./types.js";
export * from "./methods.js";
export {
  createAgentAuthenticationState,
  resolveAgentAuthenticationInteraction,
  type CreateAgentAuthenticationStateInput,
} from "./validation.js";
