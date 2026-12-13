// ------------------------------------------------------------------------------------------------
//                turnNotStarted.ts - Private definitive provider turn non-start evidence
// ------------------------------------------------------------------------------------------------

/** The adapter confirmed that the turn never reached native provider dispatch. */
export class ProviderTurnNotStartedError extends Error {
  readonly reasonCode = 'agent_provider_turn_not_started';

  constructor(
    readonly outcome: 'canceled' | 'failed',
    options?: ErrorOptions,
  ) {
    super('The provider turn did not start.', options);
    this.name = 'ProviderTurnNotStartedError';
  }
}
