/**
 * multipart/form-data uploads (design 10): Supabase's storage client sends a Blob or FormData as a
 * form with the file and a cacheControl field. This reads such a body (already buffered and size
 * limited) into the file's bytes, its content type and the cache setting.
 */
export interface FormUpload {
  data: Buffer;
  mime?: string;
  cacheControl?: string;
}

export function parseFormUpload(body: Buffer, contentType: string): FormUpload | undefined {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!m) return undefined;
  const boundary = Buffer.from(`--${(m[1] ?? m[2]).trim()}`);
  const parts: { headers: string; data: Buffer }[] = [];
  let pos = body.indexOf(boundary);
  while (pos !== -1) {
    const start = pos + boundary.length;
    // "--" after a boundary ends the form.
    if (body[start] === 0x2d && body[start + 1] === 0x2d) break;
    const headerEnd = body.indexOf('\r\n\r\n', start);
    if (headerEnd === -1) break;
    const next = body.indexOf(boundary, headerEnd + 4);
    if (next === -1) break;
    // The part's data ends with \r\n before the next boundary.
    const end = body[next - 2] === 0x0d && body[next - 1] === 0x0a ? next - 2 : next;
    parts.push({ headers: body.subarray(start, headerEnd).toString('utf8'), data: body.subarray(headerEnd + 4, end) });
    pos = next;
  }
  const field = (name: string) =>
    parts.find((p) => new RegExp(`name="${name}"`, 'i').test(p.headers) && !/filename=/i.test(p.headers));
  const file = parts.find((p) => /filename=/i.test(p.headers)) ?? parts.find((p) => /name="(file)?"/i.test(p.headers));
  if (!file) return undefined;
  const mime = /content-type:\s*([^\r\n]+)/i.exec(file.headers)?.[1].trim();
  const cache = field('cacheControl')?.data.toString('utf8').trim();
  return {
    data: Buffer.from(file.data),
    ...(mime ? { mime } : {}),
    ...(cache ? { cacheControl: /^\d+$/.test(cache) ? `max-age=${cache}` : cache } : {}),
  };
}
