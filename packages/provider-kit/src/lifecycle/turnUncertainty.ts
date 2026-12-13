// ------------------------------------------------------------------------------------------------
//                turnUncertainty.ts - Private unknown provider turn settlement evidence
// ------------------------------------------------------------------------------------------------

/** Provider delegation occurred, but no authoritative native result was observed. */
export class ProviderTurnUncertaintyError extends Error {
  readonly reasonCode = 'agent_provider_turn_outcome_uncertain';

  constructor(options?: ErrorOptions) {
    super('The provider turn outcome could not be confirmed.', options);
    this.name = 'ProviderTurnUncertaintyError';
  }
}

/** Cleanup failure cannot turn an unconfirmed native result into a definite failure. */
export function providerTurnCleanupError(error: unknown, cleanupError: unknown): Error {
  const cause = new AggregateError([error, cleanupError], 'Provider turn cleanup failed.');
  return error instanceof ProviderTurnUncertaintyError
    ? new ProviderTurnUncertaintyError({ cause })
    : cause;
}
