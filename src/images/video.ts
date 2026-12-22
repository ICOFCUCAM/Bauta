import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ApiError } from '../rest/query.js';

/**
 * Video thumbnails and media metadata with ffmpeg/ffprobe (design 06).
 *
 * Uploaded media is untrusted, so ffmpeg runs:
 *  - in a separate process with a time limit, on a private temporary copy;
 *  - with only the "file" protocol (playlists can't make it fetch URLs or read other files:
 *    the copy is the only file it is told about, and container formats are restricted to common
 *    video/audio containers, which excludes playlist and concat demuxers).
 */

const FORMATS = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts,ogg,flv,wav,mp3,aac,flac';
const TIMEOUT_MS = 30_000;

function run(
  cmd: string,
  args: string[],
  timeout = TIMEOUT_MS,
): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    let size = 0;
    c.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size > 50 * 1024 * 1024) c.kill('SIGKILL');
      else out.push(d);
    });
    c.stderr.on('data', (d) => (err = (err + d).slice(-4000)));
    const t = setTimeout(() => c.kill('SIGKILL'), timeout);
    c.on('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
    c.on('close', (code) => {
      clearTimeout(t);
      resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: err });
    });
  });
}

export class MediaTools {
  private available?: boolean;
  /** At most this many media jobs (a temporary copy plus ffmpeg) at once; a few more may wait. */
  static readonly MAX_JOBS = 2;
  static readonly MAX_WAITING = 16;
  private active = 0;
  private waiting: (() => void)[] = [];

  constructor(
    private ffmpeg: string,
    private tmpDir: string,
    private maxBytesOf: () => number,
  ) {}

  /**
   * Run one media job when a slot is free. Without a limit, every uncached thumbnail request copied
   * up to the maximum media size to disk and started ffmpeg, and anyone could ask for many on a
   * public video by varying its parameters.
   */
  private async slot<T>(job: () => Promise<T>): Promise<T> {
    if (this.active >= MediaTools.MAX_JOBS) {
      if (this.waiting.length >= MediaTools.MAX_WAITING)
        throw new ApiError(503, 'Media processing is busy; try again shortly', 'media_saturated');
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.active++;
    try {
      return await job();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }

  private get ffprobe() {
    return this.ffmpeg.replace(/ffmpeg(\.exe)?$/, 'ffprobe$1');
  }

  async isAvailable(): Promise<boolean> {
    if (this.available === undefined)
      this.available = await run(this.ffmpeg, ['-version'], 5000).then(
        (r) => r.code === 0,
        () => false,
      );
    return this.available;
  }

  /** A private temporary copy of the media, removed by `done()`. */
  private async copy(load: () => Promise<Readable | null>, size: number) {
    if (size > this.maxBytesOf())
      throw new ApiError(
        413,
        `Media larger than ${Math.round(this.maxBytesOf() / 1048576)} MB can't be processed`,
        'too_large',
      );
    if (!(await this.isAvailable()))
      throw new ApiError(501, 'Video processing needs ffmpeg on the server (FFMPEG_PATH)', 'ffmpeg_unavailable');
    const s = await load();
    if (!s) throw new ApiError(404, 'The object’s contents are missing from storage', 'not_found');
    await mkdir(this.tmpDir, { recursive: true, mode: 0o700 });
    const file = path.join(this.tmpDir, `${randomUUID()}.media`);
    try {
      await pipeline(s, createWriteStream(file, { mode: 0o600 }));
    } catch (e) {
      await rm(file, { force: true }); // a partial copy must not stay behind
      throw e;
    }
    return { file, done: () => rm(file, { force: true }) };
  }

  private safeInput(file: string) {
    return ['-protocol_whitelist', 'file', '-format_whitelist', FORMATS, '-i', `file:${file}`];
  }

  /** A PNG frame at `time` seconds (or the first frame, for shorter videos). */
  frame(load: () => Promise<Readable | null>, size: number, time: number): Promise<Buffer> {
    return this.slot(() => this.frameNow(load, size, time));
  }

  private async frameNow(load: () => Promise<Readable | null>, size: number, time: number): Promise<Buffer> {
    const { file, done } = await this.copy(load, size);
    try {
      for (const t of time > 0 ? [time, 0] : [0]) {
        const r = await run(this.ffmpeg, [
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          String(t),
          ...this.safeInput(file),
          '-frames:v',
          '1',
          '-f',
          'image2pipe',
          '-vcodec',
          'png',
          'pipe:1',
        ]);
        if (r.code === 0 && r.stdout.length) return r.stdout;
        if (t === 0)
          throw new ApiError(
            422,
            `Could not extract a frame: ${r.stderr.trim().split('\n').pop() ?? 'unknown error'}`,
            'video_unreadable',
          );
      }
      throw new ApiError(422, 'Could not extract a frame', 'video_unreadable');
    } finally {
      await done();
    }
  }

  /** Duration, dimensions and codecs. */
  probe(load: () => Promise<Readable | null>, size: number) {
    return this.slot(() => this.probeNow(load, size));
  }

  private async probeNow(load: () => Promise<Readable | null>, size: number) {
    const { file, done } = await this.copy(load, size);
    try {
      const r = await run(this.ffprobe, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        ...this.safeInput(file),
      ]);
      if (r.code !== 0) throw new ApiError(422, 'Not a readable media file', 'media_unreadable');
      const j = JSON.parse(r.stdout.toString()) as {
        format?: { duration?: string; bit_rate?: string; format_name?: string };
        streams?: {
          codec_type: string;
          codec_name: string;
          width?: number;
          height?: number;
          r_frame_rate?: string;
          sample_rate?: string;
          channels?: number;
        }[];
      };
      const video = j.streams?.find((s) => s.codec_type === 'video');
      const audio = j.streams?.find((s) => s.codec_type === 'audio');
      const [num, den] = (video?.r_frame_rate ?? '0/1').split('/').map(Number);
      return {
        container: j.format?.format_name ?? null,
        duration: j.format?.duration ? Number(j.format.duration) : null,
        bit_rate: j.format?.bit_rate ? Number(j.format.bit_rate) : null,
        video: video
          ? {
              codec: video.codec_name,
              width: video.width ?? null,
              height: video.height ?? null,
              fps: den ? Math.round((num / den) * 100) / 100 : null,
            }
          : null,
        audio: audio
          ? {
              codec: audio.codec_name,
              sample_rate: audio.sample_rate ? Number(audio.sample_rate) : null,
              channels: audio.channels ?? null,
            }
          : null,
      };
    } finally {
      await done();
    }
  }
}
