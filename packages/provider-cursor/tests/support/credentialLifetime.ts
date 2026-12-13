// ------------------------------------------------------------------------------------------------
//                credentialLifetime.ts - The background Task fixture the credential lifetime tests share
// ------------------------------------------------------------------------------------------------


export const key = 'test-value-0000-background';
export const ordinary = 'Q'.repeat(key.length);
export const task = { callId: 'background', modelCallId: 'model' };
export const child = { description: 'Check background work', prompt: 'Read the fixture.' };
