// ------------------------------------------------------------------------------------------------
//                sensitiveText.ts - Adversarial synthetic credential vocabulary
// ------------------------------------------------------------------------------------------------

interface SensitiveFixture {
  readonly label: string;
  readonly value: string;
  readonly forbidden: readonly string[];
  readonly urlCredential?: boolean;
}

export const SENSITIVE_FIXTURES: readonly SensitiveFixture[] = [
  {
    label: 'authorization schemes preserve readable scheme names',
    value: 'bEaReR bearer.canary-material-0001 BASIC YmFzaWMtY2FuYXJ5LTAwMDI=',
    forbidden: ['bearer.canary-material-0001', 'YmFzaWMtY2FuYXJ5LTAwMDI='],
  },
  {
    label: 'mixed-case assignments and quoted properties preserve their keys',
    value: 'Api_Key=assignment-canary-0003, password=\'quoted canary, 0004\' {"SESSION_TOKEN":"json-canary-0005"}',
    forbidden: ['assignment-canary-0003', 'quoted canary, 0004', 'json-canary-0005'],
  },
  {
    label: 'sensitive CLI options cover whitespace and equals forms',
    value: '--client-secret cli-canary-0006 --oauth_token="quoted cli canary, 0007"',
    forbidden: ['cli-canary-0006', 'quoted cli canary, 0007'],
  },
  {
    label: 'recognized opaque families cover provider and infrastructure tokens',
    value: [
      'sk-canary00000008',
      'xai-canary00000009',
      'ghp_canary0000000010',
      'github_pat_canary0000000011',
      'xoxb-canary0000000012',
      'dop_v1_canary0000000013',
      'AKIA0000000000000014',
    ].join(' '),
    forbidden: [
      'sk-canary00000008',
      'xai-canary00000009',
      'ghp_canary0000000010',
      'github_pat_canary0000000011',
      'xoxb-canary0000000012',
      'dop_v1_canary0000000013',
      'AKIA0000000000000014',
    ],
  },
  {
    label: 'URL userinfo is removed as one credential-bearing URL',
    value: 'upstream=https://canary-user:canary-pass@example.invalid/v1',
    forbidden: ['canary-user', 'canary-pass'],
    urlCredential: true,
  },
  {
    label: 'encoded signed query credentials are detected before replacement',
    value: 'retry https://example.invalid/v1?api%5Fkey=encoded-canary-0015&mode=test',
    forbidden: ['encoded-canary-0015'],
    urlCredential: true,
  },
  {
    label: 'private key blocks are removed as a unit',
    value: [
      '-----BEGIN PRIVATE KEY-----',
      'private-key-canary-body-0016',
      '-----END PRIVATE KEY-----',
    ].join('\n'),
    forbidden: ['private-key-canary-body-0016'],
  },
];
