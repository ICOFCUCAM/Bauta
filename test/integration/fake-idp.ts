/**
 * A fake OpenID Connect provider for tests. It serves real discovery documents
 * and key sets and signs real ID tokens, so the server's verification runs
 * unchanged. Several issuers live under one server: <base>/<name>.
 */
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload, type KeyLike } from 'jose';

export interface TokenRequest {
  issuer: string;
  form: URLSearchParams;
}

export class FakeIdp {
  base = '';
  private server?: Server;
  private key!: KeyLike;
  private jwk!: Record<string, unknown>;
  /** A key the provider does NOT publish (an attacker's). */
  attackerKey!: KeyLike;
  private codes = new Map<string, { issuer: string; claims: JWTPayload; opts: SignOpts }>();
  readonly tokenRequests: TokenRequest[] = [];
  /** Extra fields for the next token response (e.g. an access token). */
  tokenExtras: Record<string, unknown> = {};

  async start() {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    this.key = privateKey;
    this.jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    this.attackerKey = (await generateKeyPair('RS256')).privateKey;
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const url = new URL(req.url!, this.base);
        const [, name, ...rest] = url.pathname.split('/');
        const issuer = `${this.base}/${name}`;
        const path = rest.join('/');
        res.setHeader('content-type', 'application/json');
        if (path === '.well-known/openid-configuration') {
          return res.end(
            JSON.stringify({
              issuer,
              authorization_endpoint: `${issuer}/authorize`,
              token_endpoint: `${issuer}/token`,
              jwks_uri: `${issuer}/jwks`,
            }),
          );
        }
        if (path === 'jwks') return res.end(JSON.stringify({ keys: [this.jwk] }));
        if (path === 'token') {
          const form = new URLSearchParams(body);
          this.tokenRequests.push({ issuer, form });
          const grant = this.codes.get(form.get('code') ?? '');
          this.codes.delete(form.get('code') ?? '');
          if (!grant) {
            res.statusCode = 400;
            return res.end(JSON.stringify({ error: 'invalid_grant' }));
          }
          void this.sign(grant.issuer, grant.claims, grant.opts).then((idToken) =>
            res.end(
              JSON.stringify({
                access_token: 'at-' + randomBytes(4).toString('hex'),
                id_token: idToken,
                ...this.tokenExtras,
              }),
            ),
          );
          return;
        }
        res.statusCode = 404;
        res.end('{}');
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', () => r()));
    this.base = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
    return this;
  }

  stop() {
    this.server?.close();
  }

  issuer(name: string) {
    return `${this.base}/${name}`;
  }

  /** Approve a sign-in: returns the authorization code the browser brings back. */
  approve(issuerName: string, claims: JWTPayload, opts: SignOpts = {}) {
    const code = randomBytes(12).toString('hex');
    this.codes.set(code, { issuer: this.issuer(issuerName), claims, opts });
    return code;
  }

  /** Sign an ID token as this provider (or, with opts, a forged/broken one). */
  async sign(issuer: string, claims: JWTPayload, opts: SignOpts = {}): Promise<string> {
    if (opts.alg === 'none') {
      const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const now = Math.floor(Date.now() / 1000);
      return `${enc({ alg: 'none', typ: 'JWT' })}.${enc({ iss: issuer, iat: now, exp: now + 600, ...claims })}.`;
    }
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer((claims.iss as string) ?? issuer)
      .setIssuedAt(opts.iat ?? now)
      .setExpirationTime(opts.exp ?? now + 600)
      .sign(opts.forged ? this.attackerKey : this.key);
  }
}

export interface SignOpts {
  /** Sign with a key the provider never published. */
  forged?: boolean;
  alg?: 'none';
  iat?: number;
  exp?: number;
}
