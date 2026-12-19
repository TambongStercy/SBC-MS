import { spawn } from 'child_process';
import { promises as fs, readFileSync } from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import cloudStorageService from './cloudStorage.service';
import { acquireTranscodeSlot, releaseTranscodeSlot, runFfmpeg } from './media-compression.service';
import logger from '../utils/logger';

const log = logger.getLogger('Watermark');

/**
 * The SBC band burned into free Ads Network creatives (« annonces solidaires »).
 *
 * Rufus, 2026-12-19: free ads (avis de recherche, collectes for a sick person)
 * carry « avec SBC gagne l'argent avec tes vues WhatsApp » — the price of the
 * free reach is that every status advertises SBC.
 *
 * The band is ADDED below the picture, never drawn over it: these posters carry
 * their most important line at the bottom (a phone number, « appelez le… »),
 * and covering it would defeat the ad.
 */
export const WATERMARK_LINES = ["Avec SBC, gagne de l'argent", 'avec tes vues WhatsApp'];

const BRAND_BLUE = '#115CF6';
const FONT_STACK = "Lato, 'DejaVu Sans', Arial, Helvetica, sans-serif";

/** Narrower than this, the text would be unreadable on a phone: small images are scaled up first. */
const MIN_WIDTH = 480;
const MAX_IMAGE_WIDTH = 1920;
const MAX_VIDEO_WIDTH = Number(process.env.UPLOAD_MAX_VIDEO_PX || 1280);
const VIDEO_CRF = Number(process.env.WATERMARK_VIDEO_CRF || 26);
/** A free creative is a flyer or a short status video; anything bigger is refused before it is pulled into memory. */
const MAX_SOURCE_BYTES = 100 * 1024 * 1024;

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

// Resolved from the project root, so the same path works from src/ (ts-node) and dist/.
let logoCache: Buffer | null = null;
const logo = (): Buffer => {
    if (!logoCache) logoCache = readFileSync(path.resolve(__dirname, '../../assets/sbc-logo.png'));
    return logoCache;
};

const escapeXml = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&#39;');

/**
 * The band for a picture `width` pixels wide: the logo on a white tile, then the
 * two lines in white on SBC blue. Sized from the width so it reads the same on a
 * 480 px flyer and a 1920 px photo. Height is even (x264 needs even dimensions).
 */
export const renderBand = async (width: number): Promise<{ png: Buffer; height: number }> => {
    const pad = Math.round(width * 0.03);
    // Bounded by what fits: the longer line is ~27 characters at ~0.56 em each.
    let fontSize = width * 0.045;
    const height0 = (fs: number) => fs * 2.9;
    const logoSize0 = (fs: number) => Math.round(height0(fs) * 0.72);
    const textRoom = (fs: number) => width - logoSize0(fs) - pad * 3;
    while (fontSize > 10 && textRoom(fontSize) < 27 * 0.56 * fontSize) fontSize -= 1;
    fontSize = Math.round(fontSize);

    const height = even(height0(fontSize));
    const logoSize = Math.round(height * 0.72);
    const logoTop = Math.round((height - logoSize) / 2);
    const textX = pad + logoSize + pad;
    const line1Y = Math.round(height / 2 - fontSize * 0.18);
    const line2Y = Math.round(height / 2 + fontSize * 0.98);
    const radius = Math.round(logoSize * 0.2);

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <rect width="100%" height="100%" fill="${BRAND_BLUE}"/>
  <rect x="${pad}" y="${logoTop}" width="${logoSize}" height="${logoSize}" rx="${radius}" ry="${radius}" fill="#ffffff"/>
  <g font-family="${FONT_STACK}" font-weight="800" font-size="${fontSize}" fill="#ffffff">
    <text x="${textX}" y="${line1Y}">${escapeXml(WATERMARK_LINES[0])}</text>
    <text x="${textX}" y="${line2Y}">${escapeXml(WATERMARK_LINES[1])}</text>
  </g>
</svg>`;

    const inset = Math.round(logoSize * 0.08);
    // The logo file has a wide transparent margin; trimmed, it fills its tile.
    const logoPng = await sharp(await sharp(logo()).trim().toBuffer())
        .resize(logoSize - inset * 2, logoSize - inset * 2, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 0 } })
        .png()
        .toBuffer();

    const png = await sharp(Buffer.from(svg))
        .composite([{ input: logoPng, left: pad + inset, top: logoTop + inset }])
        .png()
        .toBuffer();

    return { png, height };
};

/** A still image with the band added below it, as JPEG (what WhatsApp statuses take best). */
export const watermarkImage = async (input: Buffer): Promise<Buffer> => {
    const meta = await sharp(input).metadata();
    // EXIF orientation 5–8 means the stored width is the displayed height.
    const rotated = (meta.orientation ?? 1) >= 5;
    const shownWidth = (rotated ? meta.height : meta.width) ?? MIN_WIDTH;
    const targetWidth = even(Math.min(MAX_IMAGE_WIDTH, Math.max(MIN_WIDTH, shownWidth)));

    const base = await sharp(input)
        .rotate()
        .resize({ width: targetWidth })
        .flatten({ background: '#ffffff' })
        .toBuffer({ resolveWithObject: true });

    const band = await renderBand(base.info.width);
    return sharp(base.data)
        .extend({ bottom: band.height, background: BRAND_BLUE })
        .composite([{ input: band.png, left: 0, top: base.info.height }])
        .jpeg({ quality: 86, mozjpeg: true })
        .toBuffer();
};

type Probe = { width: number; height: number };

const probeVideo = (file: string): Promise<Probe> =>
    new Promise((resolve, reject) => {
        const proc = spawn('ffprobe', [
            '-v', 'error', '-select_streams', 'v:0',
            '-show_entries', 'stream=width,height:stream_side_data=rotation:stream_tags=rotate',
            '-of', 'json', file,
        ]);
        let out = '';
        proc.stdout.on('data', d => { out += String(d); });
        proc.on('error', reject);
        proc.on('close', code => {
            if (code !== 0) return reject(new Error(`ffprobe exited ${code}`));
            try {
                const stream = JSON.parse(out).streams?.[0];
                if (!stream?.width || !stream?.height) return reject(new Error('no video stream'));
                const rotation = Math.abs(Number(
                    stream.side_data_list?.find((s: any) => s.rotation != null)?.rotation
                    ?? stream.tags?.rotate ?? 0,
                )) % 180;
                // ffmpeg turns the frames upright before the filters run, so a phone
                // video stored sideways must be laid out with its sides swapped.
                resolve(rotation === 90
                    ? { width: stream.height, height: stream.width }
                    : { width: stream.width, height: stream.height });
            } catch (err) {
                reject(err);
            }
        });
    });

/** A video with the band added below every frame, H.264/AAC MP4 like every stored video. */
export const watermarkVideo = async (input: Buffer): Promise<Buffer> => {
    await acquireTranscodeSlot();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sbc-watermark-'));
    try {
        const src = path.join(dir, 'in');
        const bandFile = path.join(dir, 'band.png');
        const out = path.join(dir, 'out.mp4');
        await fs.writeFile(src, input);

        const { width, height } = await probeVideo(src);
        const targetWidth = even(Math.min(MAX_VIDEO_WIDTH, Math.max(MIN_WIDTH, width)));
        const targetHeight = even(height * targetWidth / width);
        const band = await renderBand(targetWidth);
        await fs.writeFile(bandFile, band.png);

        await runFfmpeg([
            '-y', '-i', src, '-i', bandFile,
            '-filter_complex',
            `[0:v]scale=${targetWidth}:${targetHeight},setsar=1,`
            + `pad=${targetWidth}:${targetHeight + band.height}:0:0:color=0x115CF6[base];`
            + `[base][1:v]overlay=0:${targetHeight},format=yuv420p[v]`,
            '-map', '[v]', '-map', '0:a?',
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(VIDEO_CRF),
            '-c:a', 'aac', '-b:a', '96k',
            '-movflags', '+faststart',
            out,
        ]);
        return await fs.readFile(out);
    } finally {
        releaseTranscodeSlot();
        await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
};

// --- Jobs: an image answers at once, a video is made in the background ---

type JobState = 'running' | 'ready' | 'failed';
const jobs = new Map<string, { state: JobState; error?: string; at: number }>();

const forgetOldJobs = () => {
    const cutoff = Date.now() - 6 * 60 * 60 * 1000;
    for (const [key, job] of jobs) if (job.at < cutoff && job.state !== 'running') jobs.delete(key);
};

export class WatermarkSourceError extends Error {
    constructor(message: string, public readonly status: number) { super(message); }
}

const isVideo = (contentType: string | undefined, fileId: string) =>
    contentType?.startsWith('video/') || /\.(mp4|mov|m4v|webm|3gp|mkv|avi)$/i.test(fileId.split('?')[0]);

/**
 * Makes the watermarked copy of `sourceFileId` under a new name; the source is
 * left untouched. An image is ready when this returns. A video is ready later:
 * ask `watermarkStatus` with the returned id. Nothing is stored under that id
 * until the copy is complete, so it can never be served without its band.
 */
export const startWatermark = async (sourceFileId: string): Promise<{
    fileId: string; mimeType: string; mediaType: 'image' | 'video'; ready: boolean;
}> => {
    forgetOldJobs();

    let stat: Awaited<ReturnType<typeof cloudStorageService.statFile>>;
    try {
        stat = await cloudStorageService.statFile(sourceFileId);
    } catch {
        throw new WatermarkSourceError('Fichier introuvable.', 404);
    }
    if (Number(stat.size ?? 0) > MAX_SOURCE_BYTES) {
        throw new WatermarkSourceError('Fichier trop volumineux (100 Mo au plus).', 413);
    }
    const video = isVideo(stat.contentType, sourceFileId);
    if (!video && !stat.contentType?.startsWith('image/') && !/\.(jpe?g|png|webp|heic|heif|gif)$/i.test(sourceFileId)) {
        throw new WatermarkSourceError('Seules les images et les vidéos sont acceptées.', 415);
    }

    const source = await cloudStorageService.downloadFile(sourceFileId);
    const base = (sourceFileId.split('/').pop() ?? 'creative')
        .replace(/\.[^.]+$/, '')
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 60);
    const fileId = `watermarked/${Date.now()}_${base}.${video ? 'mp4' : 'jpg'}`;

    if (!video) {
        const out = await watermarkImage(source);
        await cloudStorageService.uploadFile(out, 'image/jpeg', fileId);
        log.info(`Watermarked image ${sourceFileId} -> ${fileId}`);
        return { fileId, mimeType: 'image/jpeg', mediaType: 'image', ready: true };
    }

    jobs.set(fileId, { state: 'running', at: Date.now() });
    void (async () => {
        try {
            const out = await watermarkVideo(source);
            await cloudStorageService.uploadFile(out, 'video/mp4', fileId);
            jobs.set(fileId, { state: 'ready', at: Date.now() });
            log.info(`Watermarked video ${sourceFileId} -> ${fileId} (${(out.length / 1048576).toFixed(1)} MiB)`);
        } catch (err) {
            jobs.set(fileId, { state: 'failed', error: (err as Error).message, at: Date.now() });
            log.warn(`Watermarking video ${sourceFileId} failed: ${(err as Error).message}`);
        }
    })();
    return { fileId, mimeType: 'video/mp4', mediaType: 'video', ready: false };
};

/**
 * Where a watermarked copy stands. `unknown` means this process has no record and
 * nothing is stored: the job was lost (a restart), so the caller asks again.
 */
export const watermarkStatus = async (fileId: string): Promise<{ state: JobState | 'unknown'; error?: string }> => {
    const job = jobs.get(fileId);
    if (job) return { state: job.state, error: job.error };
    try {
        await cloudStorageService.statFile(fileId);
        return { state: 'ready' };
    } catch {
        return { state: 'unknown' };
    }
};
