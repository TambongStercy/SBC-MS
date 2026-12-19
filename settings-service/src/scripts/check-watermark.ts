/**
 * Asserts the SBC band of free Ads Network creatives (« annonces solidaires »).
 *
 * Needs ffmpeg/ffprobe on the PATH. Touches no storage. Pass a directory to keep
 * the rendered files for a look:
 *
 *   npx ts-node src/scripts/check-watermark.ts [outDir]
 */
import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { renderBand, watermarkImage, watermarkVideo } from '../services/watermark.service';

let failures = 0;
const check = (label: string, ok: boolean, detail = '') => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
    if (!ok) failures++;
};

const poster = (w: number, h: number, title: string) => sharp(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">`
    + `<rect width="100%" height="100%" fill="#f4f1ea"/>`
    + `<text x="50%" y="12%" text-anchor="middle" font-family="Arial" font-weight="900" font-size="${w * 0.09}" fill="#c00">${title}</text>`
    + `<rect x="${w * 0.2}" y="${h * 0.18}" width="${w * 0.6}" height="${h * 0.5}" fill="#bbb"/>`
    + `<text x="50%" y="${h * 0.8}" text-anchor="middle" font-family="Arial" font-size="${w * 0.05}" fill="#111">Disparu depuis le 12/12 à Douala</text>`
    + `<text x="50%" y="${h * 0.94}" text-anchor="middle" font-family="Arial" font-weight="700" font-size="${w * 0.06}" fill="#111">Appelez le 6 99 00 00 00</text>`
    + `</svg>`,
)).png().toBuffer();

/** Mean colour of a horizontal strip, to tell "untouched picture" from "blue band". */
const stripMean = async (img: Buffer, top: number, height: number) => {
    const { width } = await sharp(img).metadata();
    // stats() reads the input, not the pipeline: extract to a buffer first.
    const strip = await sharp(img).extract({ left: 0, top, width: width!, height }).toBuffer();
    const stats = await sharp(strip).stats();
    return stats.channels.slice(0, 3).map(c => Math.round(c.mean));
};

const main = async () => {
    const keep = process.argv[2];
    const dir = keep ?? await fs.mkdtemp(path.join(os.tmpdir(), 'check-watermark-'));
    await fs.mkdir(dir, { recursive: true });

    for (const width of [480, 720, 1080, 1920]) {
        const band = await renderBand(width);
        const meta = await sharp(band.png).metadata();
        check(`band ${width}px is the picture's width, even height`, meta.width === width && band.height % 2 === 0, `${meta.width}x${band.height}`);
    }

    // Portrait poster: the band is ADDED below, so the picture keeps every pixel row.
    const portrait = await poster(1080, 1350, 'AVIS DE RECHERCHE');
    const outPortrait = await watermarkImage(portrait);
    const pm = await sharp(outPortrait).metadata();
    const band1080 = await renderBand(1080);
    check('portrait: same width, taller by the band', pm.width === 1080 && pm.height === 1350 + band1080.height, `${pm.width}x${pm.height}`);
    check('portrait: stored as JPEG', pm.format === 'jpeg');
    const bottomOfPicture = await stripMean(outPortrait, 1350 - 120, 100);
    check('portrait: the poster\'s last line is not covered', bottomOfPicture[2] < 230 || bottomOfPicture[0] > 200, `rgb ${bottomOfPicture}`);
    const bandStrip = await stripMean(outPortrait, 1350 + Math.round(band1080.height * 0.1), 4);
    check('portrait: the band is SBC blue', bandStrip[2] > 180 && bandStrip[0] < 120, `rgb ${bandStrip}`);
    await fs.writeFile(path.join(dir, 'portrait.jpg'), outPortrait);

    const landscape = await watermarkImage(await poster(1600, 900, 'COLLECTE SOLIDAIRE'));
    await fs.writeFile(path.join(dir, 'landscape.jpg'), landscape);
    check('landscape: width kept', (await sharp(landscape).metadata()).width === 1600);

    const small = await watermarkImage(await poster(320, 400, 'AVIS'));
    await fs.writeFile(path.join(dir, 'small.jpg'), small);
    check('a small picture is brought up to 480 px so the text stays legible',
        (await sharp(small).metadata()).width === 480);

    // EXIF orientation 6 (phone photo held upright, stored sideways).
    const sideways = await sharp(await poster(1350, 1080, 'SIDEWAYS')).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const upright = await sharp(await watermarkImage(sideways)).metadata();
    check('a phone photo stored sideways comes out upright', upright.width === 1080, `${upright.width}x${upright.height}`);

    // Video: portrait 720x1280 with sound, 3 s.
    const src = path.join(dir, 'in.mp4');
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=size=720x1280:rate=25:duration=3',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src]);
    const t0 = Date.now();
    const video = await watermarkVideo(await fs.readFile(src));
    const out = path.join(dir, 'video.mp4');
    await fs.writeFile(out, video);
    const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height',
        '-of', 'csv=p=0', out]).toString().trim().split('\n');
    const band720 = await renderBand(720);
    check('video: H.264, picture plus band', streams.some(s => s === `h264,720,${1280 + band720.height}`), streams.join(' | '));
    check('video: the sound is kept', streams.some(s => s.startsWith('aac')));
    console.log(`      (3 s video watermarked in ${Date.now() - t0} ms)`);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-ss', '1', '-i', out, '-frames:v', '1', path.join(dir, 'video-frame.jpg')]);

    // A phone video recorded upright is stored 1280x720 with a 90° rotation.
    const landscapeSrc = path.join(dir, 'landscape-src.mp4');
    const rotatedSrc = path.join(dir, 'rotated.mp4');
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=25:duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', landscapeSrc]);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-display_rotation', '90', '-i', landscapeSrc, '-c', 'copy', rotatedSrc]);
    const rotated = path.join(dir, 'rotated-out.mp4');
    await fs.writeFile(rotated, await watermarkVideo(await fs.readFile(rotatedSrc)));
    const rdims = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height',
        '-of', 'csv=p=0', rotated]).toString().trim();
    check('a video stored sideways comes out upright', rdims.startsWith('720,'), rdims);

    if (!keep) await fs.rm(dir, { recursive: true, force: true });
    else console.log(`\nFiles in ${dir}`);
    console.log(`\n${failures === 0 ? 'All checks passed.' : `${failures} check(s) FAILED.`}`);
    process.exit(failures === 0 ? 0 : 1);
};

main().catch(err => { console.error('Failed:', err); process.exit(1); });
