// ------------------------------------------------------------------------------------------------
//                publicationFuzz.ts - Generalizes grokBuildPublicationFuzzSupport.ts
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';

export interface PublicationFuzzSecret {
  readonly kind: string;
  readonly marker: string;
  readonly value: (index: number) => string;
  readonly identity?: (index: number) => string;
}

export const PUBLICATION_FUZZ_SECRETS: readonly PublicationFuzzSecret[] = [
  {
    kind: 'user-info URL',
    marker: 'fixture-password',
    value: (index) => `https://user:fixture-password@mirror${index}.example.com/file`,
  },
  {
    kind: 'user-info URL with a control character',
    marker: 'fixture-pass',
    value: (index) => `https://user:fixture-pass\u0007word@mirror${index}.example.com/file`,
    identity: (index) => `https://user:fixture-password@mirror${index}.example.com/file`,
  },
  {
    kind: 'signed URL',
    marker: '5f1c0a9e7d3b',
    value: (index) => `https://bucket.s3.amazonaws.com/file${index}?X-Amz-Expires=300&X-Amz-Signature=5f1c0a9e7d3b`,
  },
  {
    kind: 'scheme-less signed URL',
    marker: '9a8b7c6d5e',
    value: (index) => `cdn.example.com/file${index}?sv=2024&sig=9a8b7c6d5e`,
  },
  {
    kind: 'API key',
    marker: 'Q1w2E3r4T5y6U7i8',
    value: (index) => `xai-Q1w2E3r4T5y6U7i8n${index}`,
  },
  {
    kind: 'JWT',
    marker: 'c2lnbmF0dXJlLXZhbHVl',
    value: (index) => `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmaXh0dXJlIn0.c2lnbmF0dXJlLXZhbHVl${index}`,
  },
];

export function createPublicationFuzzInjector(secret: PublicationFuzzSecret): {
  readonly text: () => string;
  readonly identity: () => string;
} {
  let index = 0;
  return {
    text: () => secret.value(index++),
    identity: () => (secret.identity ?? secret.value)(index++),
  };
}

export function assertNoPublishedSecret(published: unknown, secret: PublicationFuzzSecret): void {
  const text = JSON.stringify(published) ?? '';
  assert.equal(text.includes(secret.marker), false, `Published output contained a ${secret.kind} fixture.`);
}
