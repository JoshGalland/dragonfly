// Keycloak (OIDC) access-token verification for the web UI. API tokens (dfly_...) stay the way agents sign in.
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { DfError } from './errors.js';

export interface OidcConfig {
  issuer: string;
  clientId: string;
}

export interface OidcIdentity {
  issuer: string;
  subject: string;
  username?: string;
  name?: string;
  email?: string;
}

const unauthenticated = (why: string) =>
  new DfError(401, 'UNAUTHENTICATED', `Sign-in token rejected: ${why}`, 'Sign in again, or send "Authorization: Bearer dfly_..." with an API token.');

export function oidcConfigFromEnv(env: NodeJS.ProcessEnv = process.env): OidcConfig | null {
  const issuer = env.DRAGONFLY_OIDC_ISSUER?.trim().replace(/\/+$/, '');
  const clientId = env.DRAGONFLY_OIDC_CLIENT_ID?.trim();
  return issuer && clientId ? { issuer, clientId } : null;
}

export class OidcVerifier {
  private keys: JWTVerifyGetKey | undefined;

  /** `keys` is for tests; by default the JWKS comes from the issuer's discovery document. */
  constructor(
    readonly config: OidcConfig,
    keys?: JWTVerifyGetKey,
    private now: () => Date = () => new Date(),
  ) {
    this.keys = keys;
  }

  private async getKeys(): Promise<JWTVerifyGetKey> {
    if (this.keys) return this.keys;
    let jwksUri = `${this.config.issuer}/protocol/openid-connect/certs`;
    try {
      const res = await fetch(`${this.config.issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(5000) });
      if (res.ok) jwksUri = ((await res.json()) as { jwks_uri?: string }).jwks_uri ?? jwksUri;
    } catch {
      // fall back to Keycloak's standard JWKS path
    }
    this.keys = createRemoteJWKSet(new URL(jwksUri));
    return this.keys;
  }

  async verify(token: string): Promise<OidcIdentity> {
    let payload;
    try {
      ({ payload } = await jwtVerify(token, await this.getKeys(), {
        issuer: this.config.issuer,
        algorithms: ['RS256', 'RS384', 'RS512', 'PS256', 'ES256', 'ES384'],
        currentDate: this.now(),
        requiredClaims: ['exp', 'sub'],
      }));
    } catch (e) {
      throw unauthenticated(e instanceof Error ? e.message : 'invalid token');
    }
    if (payload.azp !== this.config.clientId) throw unauthenticated(`token was issued to '${String(payload.azp)}', not this app`);
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    return {
      issuer: this.config.issuer,
      subject: payload.sub!,
      username: str(payload.preferred_username),
      name: str(payload.name),
      email: str(payload.email),
    };
  }
}
