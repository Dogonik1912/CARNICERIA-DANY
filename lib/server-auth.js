import { createRemoteJWKSet, jwtVerify } from 'jose';

const jwksUrl = process.env.NEON_AUTH_JWKS_URL;
const baseUrl = process.env.NEON_AUTH_BASE_URL;
const jwks = jwksUrl ? createRemoteJWKSet(new URL(jwksUrl)) : null;
const issuer = baseUrl ? new URL(baseUrl).origin : null;

export async function verifyRequestIdentity(req) {
  if (!jwks || !issuer) return { error: 'Auth configuration missing', status: 503 };
  const header = req.headers.authorization || '';
  if (!header.toLowerCase().startsWith('bearer ')) {
    return { error: 'Unauthorized', status: 401 };
  }
  try {
    const { payload } = await jwtVerify(header.slice(7), jwks, { issuer });
    if (typeof payload.sub !== 'string' || !payload.sub) {
      return { error: 'Unauthorized', status: 401 };
    }
    return { userId: payload.sub };
  } catch {
    return { error: 'Unauthorized', status: 401 };
  }
}
