import { EXPECTED_CREDENTIAL_SOURCES as EXPECTED } from './credentialSourceExpectations.js';
import { CREDENTIAL_MATRIX_ROUTES, type MatrixRoute } from './credentialSourceFixtures.js';

const ENVIRONMENT = new Set(['nativeVariable', 'libraryVariable', 'proxyPassword']);
const STORES = new Set(['authStore', 'identityClaims', 'oauthStore', 'gatewayStore', 'awsProfile', 'awsTokenFile', 'awsLoginCache',
  'awsSsoCache', 'googleAccount', 'googleSubjectText', 'googleSubjectJson', 'googleExecutable', 'googleHeader', 'googlePrivateKey',
  'gcloudProxy', 'gcloudAccessToken', 'azureFederatedToken', 'openaiIdentityToken', 'otlpPrivateKey']);

const BRANCH_LABELS = new Set(['OPENAI_API_KEY', 'dotenv OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'dotenv AWS_SECRET_ACCESS_KEY',
  'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY']);

export const environmentRoutes = CREDENTIAL_MATRIX_ROUTES.filter(({ key }) => ENVIRONMENT.has(key));
export const isEnvironmentRepresentative = ({ label }: MatrixRoute) => BRANCH_LABELS.has(label);
export const storeRoutes = CREDENTIAL_MATRIX_ROUTES.filter(({ key }) => STORES.has(key));
export const tomlRoutes = CREDENTIAL_MATRIX_ROUTES.filter(({ key }) => !ENVIRONMENT.has(key) && !STORES.has(key)
  && ['modelBearer', 'messageBoardBearer', 'mcpClientSecret', 'enterpriseClientSecret', 'mcpLiteral', 'processEnvironment',
    'redactedMap', 'modelQueryParameter', 'redactedArgument'].includes(key));
export const otherRoutes = CREDENTIAL_MATRIX_ROUTES.filter((route) =>
  !environmentRoutes.includes(route) && !storeRoutes.includes(route) && !tomlRoutes.includes(route));

const encodingBranch = (route: MatrixRoute) => {
  const { grammar, origin, minimum, httpHeader, written } = EXPECTED[route.key];
  return JSON.stringify([grammar, origin, minimum, httpHeader, route.written ?? written, route.rawColon ?? false,
    route.boundary ?? 'intact', route.envNames ?? false, route.wrapper !== undefined]);
};
const CUT_REPRESENTATIVES = new Map<string, MatrixRoute>();
for (const route of [...environmentRoutes.filter(isEnvironmentRepresentative), ...tomlRoutes, ...storeRoutes, ...otherRoutes]) {
  const key = encodingBranch(route);
  if (!CUT_REPRESENTATIVES.has(key)) CUT_REPRESENTATIVES.set(key, route);
}

export function representativeSource(route: MatrixRoute) {
  const allCuts = CUT_REPRESENTATIVES.get(encodingBranch(route)) === route;
  return { allCuts, allShapes: allCuts || ENVIRONMENT.has(route.key) && isEnvironmentRepresentative(route) };
}
