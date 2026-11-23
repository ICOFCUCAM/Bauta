/**
 * Browser passkey plumbing: converts the server's JSON options into what
 * navigator.credentials expects (ArrayBuffers) and the resulting credential
 * back into JSON. Uses the native JSON helpers where the browser has them.
 */

/** Anything that can create and use passkeys given JSON options, returning JSON (e.g. a React Native module). */
export interface WebAuthnProvider {
  create(options: any): Promise<any>;
  get(options: any): Promise<any>;
}

const toBuf = (s: string): ArrayBuffer => {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
};

const toB64u = (buf: ArrayBuffer | ArrayBufferView | null | undefined): string | undefined => {
  if (!buf) return undefined;
  const bytes =
    buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const withIds = (list: any[] | undefined) => list?.map((c) => ({ ...c, id: toBuf(c.id) }));

function credentialToJSON(cred: any): any {
  if (typeof cred?.toJSON === 'function') return cred.toJSON();
  const r = cred.response;
  const response: Record<string, unknown> = { clientDataJSON: toB64u(r.clientDataJSON) };
  if (r.attestationObject) {
    response.attestationObject = toB64u(r.attestationObject);
    response.transports = typeof r.getTransports === 'function' ? r.getTransports() : [];
  } else {
    response.authenticatorData = toB64u(r.authenticatorData);
    response.signature = toB64u(r.signature);
    response.userHandle = toB64u(r.userHandle);
  }
  return {
    id: cred.id,
    rawId: toB64u(cred.rawId),
    type: cred.type,
    authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
    clientExtensionResults: cred.getClientExtensionResults?.() ?? {},
    response,
  };
}

/** The browser's passkey support (navigator.credentials). */
export const browserWebAuthn: WebAuthnProvider = {
  async create(options) {
    const PKC = (globalThis as any).PublicKeyCredential;
    if (!PKC || !globalThis.navigator?.credentials) throw new Error('Passkeys are not supported in this environment');
    const publicKey = PKC.parseCreationOptionsFromJSON
      ? PKC.parseCreationOptionsFromJSON(options)
      : {
          ...options,
          challenge: toBuf(options.challenge),
          user: { ...options.user, id: toBuf(options.user.id) },
          excludeCredentials: withIds(options.excludeCredentials),
        };
    return credentialToJSON(await navigator.credentials.create({ publicKey }));
  },
  async get(options) {
    const PKC = (globalThis as any).PublicKeyCredential;
    if (!PKC || !globalThis.navigator?.credentials) throw new Error('Passkeys are not supported in this environment');
    const publicKey = PKC.parseRequestOptionsFromJSON
      ? PKC.parseRequestOptionsFromJSON(options)
      : { ...options, challenge: toBuf(options.challenge), allowCredentials: withIds(options.allowCredentials) };
    return credentialToJSON(await navigator.credentials.get({ publicKey }));
  },
};
