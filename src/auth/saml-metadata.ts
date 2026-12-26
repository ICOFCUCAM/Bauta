import { DOMParser } from '@xmldom/xmldom';
import { ApiError } from '../rest/query.js';

// SAML identity provider metadata (gap batch 6; member sign-in M6.15). Its own module so the
// configuration can check pasted metadata when it is saved.

const MD = 'urn:oasis:names:tc:SAML:2.0:metadata';
const DS = 'http://www.w3.org/2000/09/xmldsig#';

/** What an identity provider's metadata says: its entity id, login URL and signing certificates. */
export function parseIdpMetadata(xml: string) {
  if (xml.length > 512 * 1024) throw new ApiError(400, 'Metadata is too large', 'saml_metadata_invalid');
  // Entities are never expanded (no DTDs): xmldom doesn't resolve external entities.
  if (/<!DOCTYPE/i.test(xml)) throw new ApiError(400, 'Metadata must not contain a DOCTYPE', 'saml_metadata_invalid');
  let doc;
  try {
    doc = new DOMParser({ errorHandler: { error: () => {}, fatalError: () => {}, warning: () => {} } }).parseFromString(
      xml,
      'text/xml',
    );
  } catch {
    throw new ApiError(400, 'Metadata is not valid XML', 'saml_metadata_invalid');
  }
  const entity = doc.getElementsByTagNameNS(MD, 'EntityDescriptor')[0];
  const idp = doc.getElementsByTagNameNS(MD, 'IDPSSODescriptor')[0];
  if (!entity || !idp)
    throw new ApiError(400, 'Metadata needs an EntityDescriptor with an IDPSSODescriptor', 'saml_metadata_invalid');
  const entityId = entity.getAttribute('entityID');
  if (!entityId) throw new ApiError(400, 'Metadata has no entityID', 'saml_metadata_invalid');

  const services = Array.from(idp.getElementsByTagNameNS(MD, 'SingleSignOnService'));
  const pick =
    services.find((s) => s.getAttribute('Binding')?.endsWith('HTTP-Redirect')) ??
    services.find((s) => s.getAttribute('Binding')?.endsWith('HTTP-POST'));
  const ssoUrl = pick?.getAttribute('Location');
  if (!ssoUrl) throw new ApiError(400, 'Metadata has no SingleSignOnService location', 'saml_metadata_invalid');

  const certificates: string[] = [];
  for (const key of Array.from(idp.getElementsByTagNameNS(MD, 'KeyDescriptor'))) {
    const use = key.getAttribute('use');
    if (use && use !== 'signing') continue;
    for (const c of Array.from(key.getElementsByTagNameNS(DS, 'X509Certificate'))) {
      const pem = (c.textContent ?? '').replace(/\s+/g, '');
      if (pem && !certificates.includes(pem)) certificates.push(pem);
    }
  }
  if (!certificates.length) throw new ApiError(400, 'Metadata has no signing certificate', 'saml_metadata_invalid');
  const nameIdFormat = idp.getElementsByTagNameNS(MD, 'NameIDFormat')[0]?.textContent?.trim() || null;
  // Single Logout (M6.15): the HTTP-Redirect binding, the one BautaBase speaks.
  const slo = Array.from(idp.getElementsByTagNameNS(MD, 'SingleLogoutService')).find((x) =>
    x.getAttribute('Binding')?.endsWith('HTTP-Redirect'),
  );
  const sloUrl = slo?.getAttribute('Location') || null;
  return { entityId, ssoUrl, certificates: certificates.slice(0, 5), nameIdFormat, sloUrl };
}
