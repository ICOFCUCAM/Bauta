/**
 * Image transform worker: a separate process, so a decoder crash on a
 * malicious image takes down only this worker (it is respawned), never the
 * API server. Receives jobs over IPC and returns encoded images.
 */
import sharp from 'sharp';

export interface Job {
  id: number;
  input: Buffer;
  width?: number;
  height?: number;
  resize: 'cover' | 'contain' | 'fill';
  quality: number;
  format: 'origin' | 'webp' | 'avif' | 'jpeg' | 'png';
  maxPixels: number;
}

export type JobResult =
  | { id: number; ok: true; output: Buffer; format: string; width: number; height: number }
  | { id: number; ok: false; error: string };

/** Formats accepted for transformation, identified by magic bytes (never by file name or MIME type). */
export function sniff(b: Buffer): 'jpeg' | 'png' | 'gif' | 'webp' | 'avif' | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.subarray(0, 6).toString('latin1') === 'GIF87a' || b.subarray(0, 6).toString('latin1') === 'GIF89a')
    return 'gif';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (b.subarray(4, 8).toString('latin1') === 'ftyp' && /^avi[fs]$/.test(b.subarray(8, 12).toString('latin1')))
    return 'avif';
  return null;
}

const FIT = { cover: 'cover', contain: 'inside', fill: 'fill' } as const;

export async function transform(job: Job): Promise<JobResult> {
  const kind = sniff(job.input);
  // Anything else (SVG, HEIC, TIFF, RAW, PDF...) never reaches a decoder.
  if (!kind) return { id: job.id, ok: false, error: 'unsupported image format (JPEG, PNG, GIF, WebP or AVIF only)' };
  try {
    let img = sharp(job.input, {
      limitInputPixels: job.maxPixels, // decompression-bomb guard
      sequentialRead: true,
      failOn: 'error',
      animated: false, // first frame only
    })
      .timeout({ seconds: 10 })
      .rotate(); // apply EXIF orientation before metadata is stripped
    if (job.width || job.height) {
      img = img.resize({ width: job.width, height: job.height, fit: FIT[job.resize], withoutEnlargement: true });
    }
    const format = job.format === 'origin' ? kind : job.format;
    const q = { quality: job.quality };
    img =
      format === 'jpeg'
        ? img.jpeg({ ...q, mozjpeg: true })
        : format === 'png'
          ? img.png({ compressionLevel: 9 })
          : format === 'webp'
            ? img.webp(q)
            : format === 'avif'
              ? img.avif(q)
              : img.gif();
    // sharp drops EXIF/XMP/ICC metadata (including GPS location) unless asked to keep it.
    const { data, info } = await img.toBuffer({ resolveWithObject: true });
    return { id: job.id, ok: true, output: data, format, width: info.width, height: info.height };
  } catch (e) {
    const msg = (e as Error).message;
    return {
      id: job.id,
      ok: false,
      error: /pixel limit/i.test(msg)
        ? 'image is too large to transform'
        : `could not process image: ${msg.slice(0, 200)}`,
    };
  }
}

// Started by ImageService: serve jobs from the parent.
if (process.send && process.env.STOPALAVA_IMAGE_WORKER === '1') {
  sharp.concurrency(1);
  sharp.cache(false);
  process.on('message', (job: Job) => {
    void transform({ ...job, input: Buffer.from(job.input) }).then((r) => process.send!(r));
  });
  process.on('disconnect', () => process.exit(0));
}
