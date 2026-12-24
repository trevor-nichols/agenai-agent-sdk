export const catalogUnavailable = Object.freeze({
  status: 'unsupported',
  failure: 'guest_account_unavailable',
  reason: 'Grok account catalog discovery requires a verified guest sign-in. An xAI API key cannot establish the account identity. Run the offline peer tests instead.',
  modelTasks: 0,
});

export const usage = `${catalogUnavailable.reason}
Live qualification is unavailable. The former --manifest, --consumer and --output options are retired.
Run node --test scripts/development/agent-sandbox-qualification/capabilities/catalog/guest/*.test.mjs
`;
