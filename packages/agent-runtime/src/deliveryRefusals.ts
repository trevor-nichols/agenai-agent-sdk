// ------------------------------------------------------------------------------------------------
//                deliveryRefusals.ts - The runtime's own refusals of a provider's delivery, known by identity - Dependencies: none
// ------------------------------------------------------------------------------------------------

const refusals = new WeakSet<object>();

/** Records `refusal`, which the runtime itself created, as its refusal of a delivery, and returns it. */
export function refuseAgentDelivery<Refusal extends object>(refusal: Refusal): Refusal {
  refusals.add(refusal);
  return refusal;
}

/**
 * Runs the runtime's own checks of a delivery before any application callback: what they raise is the runtime's refusal.
 * Never wrap an application callback, or anything that can rethrow a value the runtime did not create, in it.
 */
export function admitAgentDelivery<Value>(admit: () => Value): Value {
  try {
    return admit();
  } catch (refusal) {
    throw refusal !== null && typeof refusal === "object" ? refuseAgentDelivery(refusal) : refusal;
  }
}

/**
 * Whether `value` is the refusal the runtime raised itself in declining a provider's delivery to the application through
 * a validated `onBindingCreated`, `onProviderExecutionStarted` or `onOutput`, whatever its code. Only that exact object:
 * a copy, a wrapper, an error carrying it as its cause, and anything an application callback threw or rejected with, even
 * an `AgentProviderContractError` with the same code and cause, are not.
 */
export function isAgentRuntimeDeliveryRefusal(value: unknown): boolean {
  return value !== null && typeof value === "object" && refusals.has(value);
}
