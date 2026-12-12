// ------------------------------------------------------------------------------------------------
//                providerValues.ts - Guarded reads of values a provider supplied
// ------------------------------------------------------------------------------------------------

/** Reads a value a provider supplied, whose property reads and `instanceof` checks may throw (getters, Proxy traps). */
export function inspectProviderValue<Value>(read: () => Value, fallback: Value): Value {
  try {
    return read();
  } catch {
    return fallback;
  }
}
