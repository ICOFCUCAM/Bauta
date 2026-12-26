import net from 'node:net';

/**
 * Upload inspection (Sentinel). Every file stored through the Storage API, the S3 API, resumable
 * uploads or signed upload URLs passes through here while it is written:
 *
 *  - Content checks compare the file's first bytes with the type it claims. A program disguised as
 *    an image or a document, or a web page disguised as an image, is refused. Programs uploaded as
 *    programs (application/octet-stream and the like) are allowed: storage serves files as
 *    sandboxed downloads.
 *  - An optional virus scan streams the file to ClamAV (clamd) as it is written. Nothing is stored
 *    until the scan says the file is clean.
 *
 * A refused file is discarded, or, with SENTINEL_UPLOAD_QUARANTINE, kept in quarantine for an
 * administrator to review (the storage engine moves it there; see src/storage/quarantine.ts).
 */

export type UploadChecks = 'block' | 'detect' | 'off';

export interface UploadConfig {
  checks: UploadChecks;
  /** host:port, or the path of clamd's unix socket. Empty: no virus scan. */
  clamav: string;
  clamavTimeoutMs: number;
  /** Files larger than this are not sent to ClamAV (its StreamMaxLength, 25 MiB by default). */
  clamavMaxBytes: number;
  /** What to do when the scan can't run (ClamAV down, timeout, file too large). */
  clamavOnError: 'allow' | 'reject';
  /** Keep refused files in quarantine instead of discarding them. */
  quarantine: boolean;
}

export interface UploadContext {
  bucket: string;
  name: string;
  mime: string;
  ip?: string;
}

export interface UploadFinding {
  kind: 'upload_blocked' | 'upload_flagged' | 'malware_detected' | 'av_unavailable';
  reason: string;
  severity: number;
  detected?: string;
  signature?: string;
}

/** Thrown to refuse an upload; storage turns it into a 422 response. */
export class UploadRejected extends Error {
  constructor(
    message: string,
    readonly code: 'content_rejected' | 'malware_detected' | 'scan_unavailable',
    /** What Sentinel found (for the quarantine record). */
    readonly finding?: UploadFinding,
  ) {
    super(message);
  }
}

// ------------------------------------------------------------------ content sniffing

const SNIFF_BYTES = 4096;

/** What the first bytes of a file say it is. */
export function sniff(head: Buffer): string | null {
  const b = head;
  const starts = (...xs: number[]) => xs.every((x, i) => b[i] === x);
  if (starts(0x4d, 0x5a)) return 'executable/pe'; // MZ: Windows .exe, .dll
  if (starts(0x7f, 0x45, 0x4c, 0x46)) return 'executable/elf'; // Linux
  if (
    starts(0xfe, 0xed, 0xfa, 0xce) ||
    starts(0xfe, 0xed, 0xfa, 0xcf) ||
    starts(0xce, 0xfa, 0xed, 0xfe) ||
    starts(0xcf, 0xfa, 0xed, 0xfe)
  )
    return 'executable/macho'; // macOS
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (b.subarray(0, 6).toString('latin1') === 'GIF87a' || b.subarray(0, 6).toString('latin1') === 'GIF89a')
    return 'image/gif';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP')
    return 'image/webp';
  if (b.subarray(4, 12).toString('latin1').startsWith('ftypavif')) return 'image/avif';
  if (b.subarray(4, 8).toString('latin1') === 'ftyp') return 'video/mp4';
  if (starts(0x42, 0x4d)) return 'image/bmp';
  if (b.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (starts(0x50, 0x4b, 0x03, 0x04)) return 'application/zip';
  if (starts(0x1f, 0x8b)) return 'application/gzip';
  // Text: strip a byte-order mark and leading whitespace.
  const text = b
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();
  if (text.startsWith('#!')) return 'executable/script';
  // Leading comments are skipped by indexOf, not a repeated regex group (which can backtrack badly).
  const rest = skipComments(text.replace(/^<\?xml[^>]*>\s*/, '').replace(/^<!doctype svg[^>]*>\s*/, ''));
  if (/^<svg[\s>]/.test(rest)) return 'image/svg+xml';
  if (/^<(!doctype html|html|head|body|script|iframe)[\s>]/.test(skipComments(text))) return 'text/html';
  return null;
}

/** Types under which a program is honestly a program (served as a download). */
const PROGRAM_TYPES = new Set([
  'application/octet-stream',
  'application/x-msdownload',
  'application/x-msdos-program',
  'application/x-dosexec',
  'application/vnd.microsoft.portable-executable',
  'application/x-executable',
  'application/x-elf',
  'application/x-sharedlib',
  'application/x-mach-binary',
  'application/x-sh',
  'application/x-shellscript',
  'text/x-shellscript',
  'text/x-python',
  'text/x-script.python',
  'application/x-python-code',
  'text/x-perl',
  'application/x-perl',
]);

const SCRIPT_IN_SVG = /<script[\s>]|\bon[a-z]+\s*=|javascript:/i;

/** The verdict for a file's first bytes against the type it claims. */
export function judge(declared: string, head: Buffer): UploadFinding | null {
  const mime = declared.split(';')[0].trim().toLowerCase();
  const found = sniff(head);
  if (!found) return null;
  if (found.startsWith('executable/')) {
    if (found === 'executable/script' && mime.startsWith('text/') && mime !== 'text/html') return null;
    if (PROGRAM_TYPES.has(mime)) return null;
    return {
      kind: 'upload_blocked',
      severity: 5,
      reason: `a program (${found.slice(11)}) uploaded as ${mime}`,
      detected: found,
    };
  }
  if (mime.startsWith('image/') && mime !== 'image/svg+xml' && (found === 'text/html' || found === 'image/svg+xml'))
    return {
      kind: 'upload_blocked',
      severity: 4,
      reason: `a web page (${found}) uploaded as ${mime}`,
      detected: found,
    };
  if (found === 'image/svg+xml' && SCRIPT_IN_SVG.test(head.toString('utf8')))
    return { kind: 'upload_flagged', severity: 2, reason: 'an SVG image that contains script', detected: found };
  if (mime.startsWith('image/') && found.startsWith('image/') && found !== mime && !sameImage(mime, found))
    return { kind: 'upload_flagged', severity: 1, reason: `${found} uploaded as ${mime}`, detected: found };
  return null;
}

const sameImage = (a: string, b: string) =>
  [a, b].every((x) => x === 'image/jpeg' || x === 'image/jpg' || x === 'image/pjpeg');

// ------------------------------------------------------------------ ClamAV (clamd INSTREAM)

export interface ScanResult {
  clean: boolean;
  signature?: string;
  error?: string;
}

/** One streamed scan: send chunks as they are written, then ask for the verdict. */
class ClamScan {
  private socket: net.Socket;
  private reply = '';
  private ended: Promise<string>;
  private failed: string | null = null;
  private sent = 0;

  constructor(
    address: string,
    private timeoutMs: number,
  ) {
    const unix = address.startsWith('/');
    const [host, port] = unix ? ['', 0] : splitHostPort(address);
    this.socket = unix ? net.connect(address) : net.connect(port, host);
    this.socket.setTimeout(timeoutMs);
    this.ended = new Promise((resolve) => {
      this.socket.on('data', (d) => (this.reply += d.toString('latin1')));
      this.socket.on('timeout', () => {
        this.failed ??= `no answer from ClamAV within ${timeoutMs} ms`;
        this.socket.destroy();
      });
      this.socket.on('error', (e) => (this.failed ??= `ClamAV: ${e.message}`));
      this.socket.on('close', () => resolve(this.reply));
    });
    this.socket.write('zINSTREAM\0');
  }

  async push(chunk: Buffer) {
    if (this.failed) return;
    // clamd takes chunks of up to its StreamMaxLength; keep them small and respect backpressure.
    for (let i = 0; i < chunk.length; i += 64 * 1024) {
      const part = chunk.subarray(i, i + 64 * 1024);
      const len = Buffer.alloc(4);
      len.writeUInt32BE(part.length);
      this.sent += part.length;
      if (!this.socket.write(Buffer.concat([len, part]))) {
        await new Promise<void>((r) => {
          const done = () => {
            this.socket.off('drain', done);
            this.socket.off('close', done);
            r();
          };
          this.socket.on('drain', done);
          this.socket.on('close', done);
        });
      }
      if (this.socket.destroyed) {
        this.failed ??= `ClamAV closed the connection: ${this.reply.replace(/\0/g, '').trim() || 'no reason given'}`;
        return;
      }
    }
  }

  async finish(): Promise<ScanResult> {
    if (!this.failed && !this.socket.destroyed) this.socket.end(Buffer.alloc(4));
    const answer = (await this.ended).replace(/\0/g, '').trim();
    const m = /^stream:\s*(.*?)\s+(OK|FOUND|ERROR)$/i.exec(answer);
    if (m?.[2].toUpperCase() === 'OK') return { clean: true };
    if (m?.[2].toUpperCase() === 'FOUND') return { clean: false, signature: m[1] };
    return { clean: false, error: this.failed ?? (answer ? `ClamAV: ${answer}` : 'no answer from ClamAV') };
  }

  abort() {
    this.socket.destroy();
  }
}

function splitHostPort(address: string): [string, number] {
  const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(address.replace(/^tcp:\/\//, ''));
  if (!m) throw new Error(`SENTINEL_CLAMAV must be host:port or a socket path, not ${address}`);
  return [m[1], Number(m[2])];
}

/** Ask clamd whether it is up (PING → PONG). */
export async function clamPing(address: string, timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    const unix = address.startsWith('/');
    const [host, port] = unix ? ['', 0] : splitHostPort(address);
    const s = unix ? net.connect(address) : net.connect(port, host);
    let got = '';
    s.setTimeout(timeoutMs, () => s.destroy());
    s.on('data', (d) => (got += d.toString()));
    s.on('error', () => resolve(false));
    s.on('close', () => resolve(got.replace(/\0/g, '').trim() === 'PONG'));
    s.write('zPING\0');
  });
}

// ------------------------------------------------------------------ the inspector

export interface UploadScan {
  /** Called with every chunk before it is stored; throws UploadRejected to stop the upload. */
  push(chunk: Buffer): Promise<void>;
  /**
   * Called once the whole file is through; throws UploadRejected to refuse it. Resolves with the
   * reason when the virus scan could not run and the file is accepted anyway: it is stored as
   * waiting for a scan (only its owner can read it until a rescan passes).
   */
  finish(): Promise<string | void>;
  /** The upload failed for another reason: let go of the scan. */
  abort(): void;
}

export class UploadInspector {
  /** The last virus-scan failure, for the posture audit. */
  lastScanError: { message: string; at: number } | null = null;
  scanned = 0;
  rejected = 0;

  constructor(
    readonly cfg: UploadConfig,
    readonly report: (ctx: UploadContext, f: UploadFinding) => void,
  ) {}

  /** Is clamd answering? (Cached for a minute; true when no virus scan is configured.) */
  async ping(): Promise<boolean> {
    if (!this.cfg.clamav) return true;
    if (this.pinged && Date.now() - this.pinged.at < 60_000) return this.pinged.ok;
    const ok = await clamPing(this.cfg.clamav, Math.min(3000, this.cfg.clamavTimeoutMs));
    this.pinged = { ok, at: Date.now() };
    return ok;
  }
  private pinged: { ok: boolean; at: number } | null = null;

  /**
   * Scan a stored file again (one that was stored waiting for a scan). Clean, infected (with the
   * signature), or an error when the scan still can't run; never throws.
   */
  async rescan(body: AsyncIterable<Buffer | string>, size: number): Promise<ScanResult> {
    if (this.licensed && !this.licensed()) return { clean: false, error: 'Sentinel needs a licence' };
    if (!this.cfg.clamav) return { clean: false, error: 'no virus scanner is configured (SENTINEL_CLAMAV)' };
    if (size > this.cfg.clamavMaxBytes)
      return { clean: false, error: `file is larger than the ${this.cfg.clamavMaxBytes}-byte virus-scan limit` };
    const av = new ClamScan(this.cfg.clamav, this.cfg.clamavTimeoutMs);
    try {
      for await (const c of body) await av.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const r = await av.finish();
      this.scanned++;
      if (r.error) this.lastScanError = { message: r.error, at: Date.now() };
      return r;
    } catch (e) {
      av.abort();
      return { clean: false, error: (e as Error).message };
    }
  }

  /** The licence: upload inspection and virus scanning are part of Sentinel. Unset: licensed. */
  licensed?: () => boolean;

  begin(ctx: UploadContext, size?: number): UploadScan | null {
    if (this.licensed && !this.licensed()) return null;
    const checks = this.cfg.checks !== 'off';
    let av: ClamScan | null = null;
    let avSkipped: string | null = null;
    if (this.cfg.clamav) {
      if (size !== undefined && size > this.cfg.clamavMaxBytes)
        avSkipped = `file is larger than the ${this.cfg.clamavMaxBytes}-byte virus-scan limit`;
      else av = new ClamScan(this.cfg.clamav, this.cfg.clamavTimeoutMs);
    }
    if (!checks && !av && !avSkipped) return null;

    let head = Buffer.alloc(0);
    let judged = !checks;
    let total = 0;
    // In quarantine mode a refusal waits until the whole file is through, so all of it is kept.
    let refused: UploadRejected | null = null;

    const verdict = () => {
      judged = true;
      const f = judge(ctx.mime, head);
      if (!f) return;
      if (f.kind === 'upload_blocked' && this.cfg.checks === 'block') {
        this.rejected++;
        this.report(ctx, f);
        av?.abort();
        av = null;
        const e = new UploadRejected(`File rejected by BautaBase Sentinel: ${f.reason}`, 'content_rejected', f);
        if (!this.cfg.quarantine) throw e;
        refused = e;
        return;
      }
      this.report(ctx, f.kind === 'upload_blocked' ? { ...f, kind: 'upload_flagged' } : f);
    };

    const unavailable = (message: string): string => {
      this.lastScanError = { message, at: Date.now() };
      this.report(ctx, { kind: 'av_unavailable', severity: 2, reason: message });
      if (this.cfg.clamavOnError === 'reject') {
        this.rejected++;
        throw new UploadRejected(`File not accepted: the virus scan could not run (${message})`, 'scan_unavailable');
      }
      return message;
    };

    return {
      push: async (chunk: Buffer) => {
        total += chunk.length;
        if (!judged) {
          head = Buffer.concat([head, chunk.subarray(0, SNIFF_BYTES - head.length)]);
          if (head.length >= SNIFF_BYTES) verdict();
        }
        if (av && total > this.cfg.clamavMaxBytes) {
          av.abort();
          av = null;
          avSkipped = `file is larger than the ${this.cfg.clamavMaxBytes}-byte virus-scan limit`;
        }
        await av?.push(chunk);
      },
      finish: async () => {
        if (!judged) verdict();
        if (refused) throw refused;
        if (avSkipped) return unavailable(avSkipped);
        if (!av) return;
        const r = await av.finish();
        this.scanned++;
        if (r.clean) return;
        if (r.signature) {
          this.rejected++;
          const f: UploadFinding = {
            kind: 'malware_detected',
            severity: 5,
            reason: `ClamAV found ${r.signature}`,
            signature: r.signature,
          };
          this.report(ctx, f);
          throw new UploadRejected(
            `File rejected by BautaBase Sentinel: malware detected (${r.signature})`,
            'malware_detected',
            f,
          );
        }
        return unavailable(r.error ?? 'virus scan failed');
      },
      abort: () => {
        av?.abort();
      },
    };
  }
}

/** The text after any leading `<!-- … -->` comments and the whitespace between them (lower-cased input). */
function skipComments(text: string): string {
  let at = 0;
  while (text.startsWith('<!--', at)) {
    const end = text.indexOf('-->', at + 4);
    if (end < 0) return '';
    at = end + 3;
    while (at < text.length && /\s/.test(text[at])) at++;
  }
  return text.slice(at);
}
