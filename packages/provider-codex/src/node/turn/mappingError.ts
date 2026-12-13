export class CodexTurnMappingError extends Error {
  constructor(readonly reasonCode: string) {
    super(reasonCode);
    this.name = 'CodexTurnMappingError';
  }
}
