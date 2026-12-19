import { Request, Response, NextFunction } from 'express';
import settingsService from '../../services/settings.service'; // Import the instance directly
import GoogleDriveService from '../../services/googleDrive.service'; // Import Drive service
import cloudStorageService, { LONG_CACHE_CONTROL, PENDING_CACHE_CONTROL } from '../../services/cloudStorage.service'; // Import Cloud Storage service
import { r2Config, LEGACY_PUBLIC_PREFIXES } from '../../services/r2.client';

/** How long a video may wait for its compressed copy before its original is final. */
const PENDING_GIVE_UP_MS = 15 * 60 * 1000;
import logger from '../../utils/logger';
import { NotFoundError, AppError, BadRequestError, ForbiddenError } from '../../utils/errors'; // Assuming custom error classes
import axios from 'axios';
import { isAdminRequest } from '../middleware/auth.middleware';
import { readAdminFilters } from '../../utils/admin-filters';
import sharp from 'sharp';
import { v4 as uuidv4 } from 'uuid';
import path from 'path';

const log = logger.getLogger('SettingsController');

// Remove the instantiation, use the imported instance directly
// const settingsService = new SettingsService(); 

export const getSettings = async (req: Request, res: Response, next: NextFunction) => {
    log.info('Handling GET /settings request');
    try {
        // Use the imported instance
        const settings = await settingsService.getSettings();
        if (!settings) {
            log.info('No settings found.');
            // Decide whether to return 404 or an empty/default object
            // Returning success: true with null data is often preferred for GET
            return res.status(200).json({ success: true, data: null, message: 'No settings configured yet.' });
        }
        log.info('Settings retrieved successfully');
        // GET /settings takes no login: the Winner VIP group link goes to admins only
        // (Winner members get it from user-service's offers).
        const data: Record<string, any> = typeof (settings as any).toObject === 'function' ? (settings as any).toObject() : { ...settings };
        if (!isAdminRequest(req)) delete data.winnerVipGroupUrl;
        res.status(200).json({ success: true, data });
    } catch (error) {
        log.error('Error fetching settings:', error);
        next(new AppError('Failed to retrieve settings', 500));
    }
};

// Controller for updating non-file settings (like URLs)
export const updateSettings = async (req: Request, res: Response, next: NextFunction) => {
    log.info('Handling PUT /settings request', req.body);
    // Explicitly pick allowed fields to prevent unwanted updates
    const { whatsappGroupUrl, telegramGroupUrl, discordGroupUrl, winnerVipGroupUrl } = req.body;
    const updateData = { whatsappGroupUrl, telegramGroupUrl, discordGroupUrl, winnerVipGroupUrl };

    // An empty string clears the VIP link (the button disappears); anything else
    // must be a WhatsApp link, since it is opened as-is from the member's pack card.
    if (winnerVipGroupUrl !== undefined) {
        const vip = String(winnerVipGroupUrl ?? '').trim();
        if (vip && !/^https:\/\/(chat\.whatsapp\.com|wa\.me|(www\.)?whatsapp\.com)\//i.test(vip)) {
            return next(new BadRequestError('Le lien du groupe VIP doit être un lien WhatsApp (https://chat.whatsapp.com/…).'));
        }
        updateData.winnerVipGroupUrl = vip;
    }

    // Remove undefined fields so they don't overwrite existing values with null
    Object.keys(updateData).forEach(key => updateData[key as keyof typeof updateData] === undefined && delete updateData[key as keyof typeof updateData]);

    if (Object.keys(updateData).length === 0) {
        log.warn('Update settings request received with no valid fields.');
        return next(new BadRequestError('No valid settings fields provided for update.'));
    }

    try {
        const updatedSettings = await settingsService.updateSettings(updateData);
        log.info('Settings updated successfully.');
        res.status(200).json({ success: true, data: updatedSettings, message: 'Settings updated successfully.' });
    } catch (error) {
        log.error('Error updating settings:', error);
        next(new AppError('Failed to update settings', 500));
    }
};

// GET /settings/internal/winner-vip-link (service secret) — user-service shows it to Pack Winner members.
export const getWinnerVipLink = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const settings = await settingsService.getSettings();
        res.status(200).json({ success: true, data: { link: settings?.winnerVipGroupUrl || null } });
    } catch (error) {
        log.error('Error fetching the Winner VIP link:', error);
        next(new AppError('Failed to retrieve the Winner VIP link', 500));
    }
};

// export const getCompanyLogo = async (req: Request, res: Response, next: NextFunction) => {
//     // This is likely obsolete now, as the logo URL is part of getSettings
// };

// Generic helper for file upload controllers
const handleFileUpload = async (
    req: Request,
    res: Response,
    next: NextFunction,
    serviceMethod: (file: Express.Multer.File) => Promise<any>,
    fieldName: string // e.g., 'companyLogo', 'termsPdf'
) => {
    log.info(`Handling POST /settings/${fieldName} request`);
    if (!req.file) {
        log.warn(`No file uploaded in request for ${fieldName}.`);
        return next(new BadRequestError(`No file uploaded. Please provide a ${fieldName} file.`));
    }

    try {
        log.info(`Received ${fieldName} file: ${req.file.originalname}, size: ${req.file.size}`);
        const updatedSettings = await serviceMethod(req.file);
        log.info(`${fieldName} updated successfully.`);
        res.status(200).json({ success: true, data: updatedSettings, message: `${fieldName} updated successfully.` });
    } catch (error) {
        log.error(`Error uploading ${fieldName}:`, error);
        next(new AppError(`Failed to update ${fieldName}`, 500));
    }
};

export const uploadCompanyLogo = async (req: Request, res: Response, next: NextFunction) => {
    await handleFileUpload(req, res, next, settingsService.updateCompanyLogo.bind(settingsService), 'companyLogo');
};

export const uploadTermsPdf = async (req: Request, res: Response, next: NextFunction) => {
    await handleFileUpload(req, res, next, settingsService.updateTermsPdf.bind(settingsService), 'termsPdf');
};

export const uploadPresentationVideo = async (req: Request, res: Response, next: NextFunction) => {
    await handleFileUpload(req, res, next, settingsService.updatePresentationVideo.bind(settingsService), 'presentationVideo');
};

export const uploadPresentationPdf = async (req: Request, res: Response, next: NextFunction) => {
    await handleFileUpload(req, res, next, settingsService.updatePresentationPdf.bind(settingsService), 'presentationPdf');
};

// Controller method for generic file uploads
export const uploadGenericFile = async (req: Request, res: Response, next: NextFunction) => {
    log.info('Handling POST /files/upload request (generic file upload)');
    if (!req.file) {
        log.warn('No file uploaded in generic upload request.');
        return next(new BadRequestError('No file uploaded. Please provide a file.'));
    }

    try {
        log.info(`Received generic file: ${req.file.originalname}, size: ${req.file.size}`);
        // Use the imported instance
        const fileInfo = await settingsService.uploadGenericFile(req.file);
        log.info('Generic file uploaded and processed successfully.');
        // Return the file info (id, url, name, type, size)
        res.status(200).json({ success: true, data: fileInfo, message: 'File uploaded successfully.' });
    } catch (error) {
        log.error('Error uploading generic file:', error);
        next(new AppError('Failed to process file upload', 500));
    }
};

// Controller method for INTERNAL service-to-service file uploads
export const internalUploadFile = async (req: Request, res: Response, next: NextFunction) => {
    log.info('Handling POST /internal/upload request (internal service upload)');
    const folderName = req.body.folderName as string | undefined;

    if (!req.file) {
        log.warn('No file provided in internal upload request.');
        return next(new BadRequestError('No file uploaded.'));
    }

    try {
        log.info(`Received internal file: ${req.file.originalname}, size: ${req.file.size}, target folder: ${folderName || 'default'}`);
        // Call service method, passing the file and potential folder name
        const fileInfo = await settingsService.uploadGenericFile(req.file, folderName);
        log.info('Internal file uploaded and processed successfully.');
        // Return the file info (id, url, name, type, size)
        res.status(200).json({ success: true, data: fileInfo, message: 'File uploaded successfully.' }); // Use 200 OK for internal success
    } catch (error) {
        log.error('Error processing internal file upload:', error);
        // Pass specific error if available, otherwise generic
        next(error instanceof AppError ? error : new AppError('Failed to process internal file upload', 500));
    }
};

/**
 * Send an error for a file request WITHOUT the caller's cache headers.
 *
 * The success paths below set a one-year immutable Cache-Control before the
 * bytes start flowing, and an error that inherits it gets frozen at the CDN. That
 * is not hypothetical: during the 2026-09-05 billing outage Cloudflare cached the
 * resulting 404s for a year, so byte-range requests kept returning them long
 * after storage recovered — the files were fine and the edge was serving a stale
 * error nobody could clear without a manual purge.
 */
const failFile = (res: Response, status: number, message: string) => {
    if (res.headersSent) return;
    res.removeHeader('Cache-Control');
    res.removeHeader('Content-Range');
    res.removeHeader('Content-Length');
    // A missing object stays missing (keys are unique ids): let the browser and Cloudflare keep the
    // 404 for 5 min instead of asking R2 again on every render (one deleted avatar on the
    // classement page answered ~280 errors a day). Every other failure is transient: never cached.
    res.setHeader('Cache-Control', status === 404 ? 'public, max-age=300' : 'no-store');
    res.status(status).json({ success: false, message });
};

/** R2 (S3 API) says the key does not exist: `NoSuchKey`/`NotFound`, HTTP 404. */
const isMissingObject = (error: any): boolean =>
    error?.message === 'File not found' ||
    error?.name === 'NoSuchKey' || error?.Code === 'NoSuchKey' || error?.name === 'NotFound' ||
    error?.$metadata?.httpStatusCode === 404;

// Universal file proxy - handles both Google Drive and Cloud Storage files
export const getFileFromStorage = async (req: Request, res: Response, next: NextFunction) => {
    const { fileId } = req.params;
    if (!fileId) {
        log.warn('Missing fileId in proxy request');
        return res.status(400).json({ success: false, message: 'File ID is required' });
    }

    try {
        log.info(`Proxy request received for file ID: ${fileId}`);

        // Cloud Storage, detected by shape rather than by folder prefix.
        //
        // Uploads via /files/upload land at the bucket root with a plain filename
        // ("1786263530665_flyer.jpg") — no slash, no known prefix — so a
        // prefix-only test sent them down the Drive path and 404'd.
        const isFullCdnUrl = [`${r2Config.publicBaseUrl}/`, ...LEGACY_PUBLIC_PREFIXES].some(p => fileId.startsWith(p));
        const isCloudStorage = isFullCdnUrl || fileId.includes('/') || /\.[a-z0-9]{2,5}$/i.test(fileId);

        if (isCloudStorage) {
            // The storage service accepts a bare key or any stored public URL.
            const directUrl = fileId;

            // A redirect is cheaper and fine for <img>, but the bucket sends no
            // Access-Control-Allow-Origin, so anything that reads the *bytes* —
            // fetch, canvas, the Web Share API — is blocked by CORS after
            // following it. ?stream=1 pipes the file through this origin instead,
            // which is what the diffuseur share sheet needs to attach an image to
            // a WhatsApp status.
            // ?w=<px> returns a resized copy. A profile picture is a 1.8 MB
            // original rendered into a 56 px circle, and a conversation list pulls
            // a dozen of them — that is most of what made Cloud Storage egress
            // 636 GiB in August. Served from this origin so Cloudflare caches the
            // resized copy and repeat views cost nothing.
            // Video cannot be resized by sharp, and asking would be worse than not
            // asking: the whole file is pulled from the bucket — 84 MB for the
            // largest — and then thrown away when sharp rejects it. Callers pass a
            // width for a card thumbnail without always knowing the media type, so
            // this is decided here rather than trusted to them.
            const isResizable = !/\.(mp4|mov|m4v|webm|avi|mkv|pdf)$/i.test(directUrl.split('?')[0]);

            const widthParam = Number(req.query.w);
            if (isResizable && Number.isFinite(widthParam) && widthParam > 0) {
                // Bounded: an unbounded value lets anyone ask for a huge render.
                const width = Math.min(1024, Math.max(16, Math.round(widthParam)));
                const original = await cloudStorageService.downloadFile(directUrl);
                const resized = await sharp(original)
                    .rotate() // honour EXIF orientation, or phone photos come out sideways
                    .resize({ width, withoutEnlargement: true })
                    .webp({ quality: 65 })
                    .toBuffer();

                res.setHeader('Content-Type', 'image/webp');
                res.setHeader('Content-Length', String(resized.length));
                // Immutable: a given fileId+width never changes.
                res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
                return res.send(resized);
            }

            // Stored files are public content by design, and the admin panel lives
            // on admin.sniperbuisnesscenter.com — a different origin. helmet's
            // default same-origin CORP is what made every verification video
            // refuse to play there, and is why these URLs used to point straight
            // at the bucket instead.
            res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
            res.setHeader('Accept-Ranges', 'bytes');

            // Everything else is streamed through this origin as well.
            //
            // This used to 302 to the bucket, which was cheaper and fine while the
            // bucket was world-readable. It no longer is: publicAccessPrevention
            // is inherited from an org policy that overrides the allUsers IAM
            // binding, so anonymous GETs return 403 and the redirect simply sent
            // every browser to an error (2026-09-05 — this took down every image,
            // creative and verification video in the app at once).
            //
            // Serving it ourselves is also what makes Cloudflare cache it, so the
            // second viewer onward costs no egress at all.
            // A <video> element seeks by asking for byte ranges, and a server that
            // answers every request with the whole file cannot be scrubbed — some
            // browsers refuse to play it at all. Honour Range properly.
            const meta = await cloudStorageService.statFile(directUrl);
            const total = meta.size ? Number(meta.size) : undefined;
            const range = req.headers.range;

            res.setHeader('Content-Type', meta.contentType ?? 'application/octet-stream');
            // A video still waiting for its compressed copy must not be pinned in
            // Cloudflare for a year: the copy replaces it under this same URL.
            // A compression killed by a restart never comes back, though, and a
            // 60 s cache for ever would have Cloudflare re-fetch the original from
            // the bucket every minute. Past 15 minutes the original is final.
            const pending = meta.cacheControl === PENDING_CACHE_CONTROL;
            const abandoned = pending && !!meta.updated
                && Date.now() - Date.parse(meta.updated) > PENDING_GIVE_UP_MS;
            if (abandoned) {
                cloudStorageService.setCacheControl(directUrl, LONG_CACHE_CONTROL)
                    .catch(err => log.warn(`Could not settle the cache of ${fileId}: ${err.message}`));
            }
            res.setHeader(
                'Cache-Control',
                pending && !abandoned ? PENDING_CACHE_CONTROL : 'public, max-age=31536000, immutable',
            );
            if (req.query.download === '1') {
                const name = fileId.split('/').pop() ?? 'fichier';
                res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
            }

            let start: number | undefined;
            let end: number | undefined;
            if (range && total) {
                const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
                if (m) {
                    start = m[1] ? Number(m[1]) : undefined;
                    end = m[2] ? Number(m[2]) : undefined;
                    // "bytes=-500" means the LAST 500 bytes, not the first 500.
                    if (start === undefined && end !== undefined) {
                        start = Math.max(0, total - end);
                        end = total - 1;
                    } else if (start !== undefined && end === undefined) {
                        end = total - 1;
                    }
                }
            }

            if (start !== undefined && end !== undefined && total) {
                if (start >= total || end >= total || start > end) {
                    res.setHeader('Content-Range', `bytes */${total}`);
                    return res.status(416).end();
                }
                res.status(206);
                res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
                res.setHeader('Content-Length', String(end - start + 1));
            } else if (total) {
                res.setHeader('Content-Length', String(total));
            }

            const stream = cloudStorageService.streamFile(directUrl, { start, end });
            stream.on('error', (err: Error) => {
                log.error(`Error streaming ${fileId} from Cloud Storage:`, err);
                if (isMissingObject(err)) failFile(res, 404, 'File not found');
                else failFile(res, 502, 'Failed to retrieve file from storage');
            });

            return stream.pipe(res);
        }

        // Google Drive file - use proxy streaming (legacy support)
        log.info(`Serving Google Drive file via proxy: ${fileId}`);
        const { stream, mimeType, size } = await GoogleDriveService.getFileContent(fileId);

        if (mimeType) {
            res.setHeader('Content-Type', mimeType);
        }
        if (size) {
            res.setHeader('Content-Length', size);
        }
        res.setHeader('Cache-Control', 'public, max-age=31536000'); // Cache for 1 year

        stream.pipe(res);

        stream.on('error', (error: any) => {
            log.error(`Error streaming file ${fileId} from Drive:`, error);
            failFile(
                res,
                error.message === 'File not found' ? 404 : 500,
                error.message === 'File not found' ? 'File not found' : 'Error streaming file',
            );
        });

        stream.on('end', () => {
            log.debug(`Successfully streamed file ${fileId}`);
        });

    } catch (error: any) {
        if (isMissingObject(error)) {
            log.warn(`File not found in storage: ${fileId}`);
            return failFile(res, 404, 'File not found');
        }
        log.error(`Error in getFileFromStorage for file ID ${fileId}:`, error);
        if (res.headersSent) return;
        // Storage being unreachable is a transient condition — a delinquent
        // billing account, a network blip — and must never be cached as though it
        // were the file's permanent answer.
        if (error.message === 'File not found') {
            return failFile(res, 404, 'File not found');
        }
        failFile(res, 502, 'Failed to retrieve file from storage');
    }
};

// Backward compatibility alias
export const getFileFromDrive = getFileFromStorage;

/**
 * Get Thumbnail from Drive
 * Proxies the Google Drive thumbnail endpoint.
 * GET /thumbnails/:fileId?size=XXX
 */
export const getThumbnailFromDrive = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { fileId } = req.params;
        const sizeQuery = req.query.size as string | undefined;
        const size = sizeQuery && /^[0-9]+$/.test(sizeQuery) ? parseInt(sizeQuery, 10) : 500; // Default size 500px width

        if (!fileId) {
            log.warn('Thumbnail request missing fileId');
            return res.status(400).send('Missing file ID');
        }

        log.info(`Fetching thumbnail for Drive fileId: ${fileId}, size: w${size}`);
        const thumbnailUrl = `https://drive.google.com/thumbnail?id=${fileId}&sz=w${size}`;

        const response = await axios.get(thumbnailUrl, {
            responseType: 'arraybuffer', // Fetch as raw bytes
            validateStatus: (status) => status < 500, // Treat 4xx as valid response for checking headers
        });

        if (response.status >= 400) {
            log.warn(`Google Drive thumbnail endpoint returned status ${response.status} for fileId: ${fileId}`);
            // Send appropriate client error (e.g., 404 if Drive returned 404)
            return res.status(response.status).send(`Error fetching thumbnail (status: ${response.status})`);
        }

        console.log(response.data);

        // Set content type from Drive response and send data
        res.set('Content-Type', response.headers['content-type'] || 'image/jpeg'); // Default to jpeg if header missing
        res.set('Cache-Control', 'public, max-age=86400'); // Cache for 1 day
        res.send(response.data);

    } catch (error: any) {
        log.error(`Error fetching Drive thumbnail: ${error.message}`, {
            fileId: req.params.fileId,
            error: error.response?.data || error.stack // Log response data if available
        });
        // Avoid sending detailed errors to client
        res.status(500).send('Server error fetching thumbnail');
    }
};

// NEW: Controller for fetching admin balance
export const getAdminBalance = async (req: Request, res: Response, next: NextFunction) => {
    log.info('Handling GET /settings/stats/admin-balance request');
    try {
        const balance = await settingsService.getAdminBalance();
        res.status(200).json({ success: true, data: balance, message: 'Admin balance retrieved successfully.' });
    } catch (error) {
        log.error('Error fetching admin balance:', error);
        next(error); // Pass to error handler middleware
    }
};

// --- Formations Controllers ---

const ADMIN_ROLES = new Set(['admin', 'staff', 'tester']);

const isAdminCaller = (req: Request): boolean => {
    const user = (req as any).user;
    if (!user) return false;
    const role = user.role;
    if (typeof role === 'string' && ADMIN_ROLES.has(role)) return true;
    const roles = user.roles;
    if (Array.isArray(roles) && roles.some((r: any) => typeof r === 'string' && ADMIN_ROLES.has(r))) return true;
    return false;
};

const callerUserId = (req: Request): string | undefined => {
    const user = (req as any).user;
    return user?.userId || user?.id;
};

const ALLOWED_TIERS = new Set(['CLASSIQUE', 'CIBLE']);
const parseTier = (val: unknown): 'CLASSIQUE' | 'CIBLE' | undefined | null => {
    // undefined = don't touch, null / '' = clear, valid string = set
    if (val === undefined) return undefined;
    if (val === null || val === '') return null as any;
    if (typeof val === 'string' && ALLOWED_TIERS.has(val)) return val as 'CLASSIQUE' | 'CIBLE';
    return undefined; // ignore invalid
};

export const getFormations = async (req: Request, res: Response, next: NextFunction) => {
    log.info('Handling GET /settings/formations request');
    try {
        const formations = await settingsService.getFormations({
            userId: callerUserId(req),
            bypassSubscriptionFilter: isAdminCaller(req),
        });
        log.info('Formations retrieved successfully');
        res.status(200).json({ success: true, data: formations });
    } catch (error) {
        log.error('Error fetching formations:', error);
        next(new AppError('Failed to retrieve formations', 500));
    }
};

export const addFormation = async (req: Request, res: Response, next: NextFunction) => {
    log.info('Handling POST /settings/formations request', req.body);
    const { title, link, requiredSubscriptionType, decoration } = req.body;

    if (!title || !link) {
        log.warn('Missing title or link for adding formation.');
        return next(new BadRequestError('Title and link are required to add a formation.'));
    }

    const tier = parseTier(requiredSubscriptionType);
    // For add: only pass tier if it's a valid value (null/undefined both mean "no gate")
    const tierForAdd = typeof tier === 'string' ? tier : undefined;

    try {
        const newFormation = await settingsService.addFormation({
            title,
            link,
            requiredSubscriptionType: tierForAdd,
            decoration: typeof decoration === 'string' && decoration.trim() ? decoration.trim() : undefined,
        });
        log.info('Formation added successfully.', newFormation);
        res.status(201).json({ success: true, data: newFormation, message: 'Formation added successfully.' });
    } catch (error) {
        log.error('Error adding formation:', error);
        next(new AppError('Failed to add formation', 500));
    }
};

export const updateFormation = async (req: Request, res: Response, next: NextFunction) => {
    const { formationId } = req.params;
    const { title, link, requiredSubscriptionType, decoration } = req.body;
    log.info(`Handling PUT /settings/formations/${formationId} request`, req.body);

    const tier = parseTier(requiredSubscriptionType);
    const hasDecoration = decoration !== undefined;

    if (!title && !link && tier === undefined && !hasDecoration) {
        log.warn('No update data provided for formation.');
        return next(new BadRequestError('At least one field is required for update.'));
    }

    try {
        const updates: any = { title, link };
        if (tier !== undefined) updates.requiredSubscriptionType = tier; // may be null to clear or string to set
        if (hasDecoration) updates.decoration = typeof decoration === 'string' ? decoration.trim() : '';
        const updatedFormation = await settingsService.updateFormation(formationId, updates);
        log.info(`Formation with ID ${formationId} updated successfully.`, updatedFormation);
        res.status(200).json({ success: true, data: updatedFormation, message: 'Formation updated successfully.' });
    } catch (error) {
        log.error(`Error updating formation with ID ${formationId}:`, error);
        if (error instanceof NotFoundError) {
            return next(error);
        }
        next(new AppError('Failed to update formation', 500));
    }
};

export const removeFormation = async (req: Request, res: Response, next: NextFunction) => {
    const { formationId } = req.params;
    log.info(`Handling DELETE /settings/formations/${formationId} request`);

    try {
        await settingsService.removeFormation(formationId);
        log.info(`Formation with ID ${formationId} removed successfully.`);
        res.status(200).json({ success: true, message: 'Formation removed successfully.' });
    } catch (error) {
        log.error(`Error removing formation with ID ${formationId}:`, error);
        if (error instanceof NotFoundError) {
            return next(error);
        }
        next(new AppError('Failed to remove formation', 500));
    }
};

// ========== PRIVATE BUCKET OPERATIONS (for chat-service status/stories) ==========

/**
 * Upload file to PRIVATE bucket
 * POST /internal/upload-private
 * Body (multipart): file, folder (optional)
 */
export const internalUploadFilePrivate = async (req: Request, res: Response, next: NextFunction) => {
    log.info('Handling POST /internal/upload-private request (private bucket)');
    const folder = (req.body.folder as string) || 'statuses';

    if (!req.file) {
        log.warn('No file provided in private upload request.');
        return next(new BadRequestError('No file uploaded.'));
    }

    try {
        // Generate unique filename
        const ext = path.extname(req.file.originalname);
        const fileName = `${uuidv4()}${ext}`;

        log.info(`Uploading file to private bucket: ${fileName}, folder: ${folder}`);

        const result = await cloudStorageService.uploadFilePrivate(
            req.file.buffer,
            req.file.mimetype,
            fileName,
            folder
        );

        log.info('File uploaded to private bucket successfully.');

        res.status(200).json({
            success: true,
            data: {
                fileId: result.fileId,
                gcsPath: result.publicUrl, // This is actually gs:// path, not public URL
                fileName: result.fileName,
                mimeType: req.file.mimetype,
                size: req.file.size
            },
            message: 'File uploaded to private bucket successfully.'
        });
    } catch (error) {
        log.error('Error uploading file to private bucket:', error);
        next(error instanceof AppError ? error : new AppError('Failed to upload file to private bucket', 500));
    }
};

/**
 * Generate signed URL for private file
 * POST /internal/signed-url
 * Body: { filePath, expiresIn (optional) }
 */
export const internalGetSignedUrl = async (req: Request, res: Response, next: NextFunction) => {
    log.info('Handling POST /internal/signed-url request');
    const { filePath, expiresIn } = req.body;

    if (!filePath) {
        log.warn('No filePath provided in signed URL request.');
        return next(new BadRequestError('filePath is required.'));
    }

    try {
        const signedUrl = await cloudStorageService.getSignedUrl(filePath, {
            expiresIn: expiresIn || 3600 // Default 1 hour
        });

        log.info(`Generated signed URL for ${filePath}`);

        res.status(200).json({
            success: true,
            data: { signedUrl },
            message: 'Signed URL generated successfully.'
        });
    } catch (error) {
        log.error('Error generating signed URL:', error);
        next(error instanceof AppError ? error : new AppError('Failed to generate signed URL', 500));
    }
};

/**
 * Generate signed URLs for multiple files (batch)
 * POST /internal/signed-urls
 * Body: { filePaths: string[], expiresIn (optional) }
 */
export const internalGetSignedUrls = async (req: Request, res: Response, next: NextFunction) => {
    log.info('Handling POST /internal/signed-urls request (batch)');
    const { filePaths, expiresIn } = req.body;

    if (!filePaths || !Array.isArray(filePaths) || filePaths.length === 0) {
        log.warn('Invalid filePaths in batch signed URL request.');
        return next(new BadRequestError('filePaths array is required.'));
    }

    try {
        const urlMap = await cloudStorageService.getSignedUrls(filePaths, {
            expiresIn: expiresIn || 3600
        });

        // Convert Map to plain object for JSON response
        const urlsObject: Record<string, string> = {};
        urlMap.forEach((url, filePath) => {
            urlsObject[filePath] = url;
        });

        log.info(`Generated ${filePaths.length} signed URLs`);

        res.status(200).json({
            success: true,
            data: { urls: urlsObject },
            message: 'Signed URLs generated successfully.'
        });
    } catch (error) {
        log.error('Error generating batch signed URLs:', error);
        next(error instanceof AppError ? error : new AppError('Failed to generate signed URLs', 500));
    }
};

/**
 * Delete file from private bucket
 * DELETE /internal/file-private
 * Body: { filePath }
 */
/**
 * Delete an object from the PUBLIC bucket, for services that own a file's
 * lifecycle.
 *
 * Manual-verification recordings are the first caller: an admin watches one once
 * and it then sits in the bucket forever. They arrived at ~873 MiB/day once
 * verification went live, which is the fastest-growing thing we store.
 */
export const internalDeleteFile = async (req: Request, res: Response, next: NextFunction) => {
    const { fileId } = req.body;
    if (!fileId) return next(new BadRequestError('fileId is required.'));

    try {
        await cloudStorageService.deleteFile(fileId);
        log.info(`File deleted from public bucket: ${fileId}`);
        res.status(200).json({ success: true, message: 'File deleted successfully.' });
    } catch (error: any) {
        // Already gone is the outcome the caller wanted.
        if (error?.code === 404 || /No such object/i.test(error?.message ?? '')) {
            log.info(`File ${fileId} was already absent from the public bucket`);
            return res.status(200).json({ success: true, message: 'File already absent.' });
        }
        log.error('Error deleting file from public bucket:', error);
        next(error instanceof AppError ? error : new AppError('Failed to delete file', 500));
    }
};

export const internalDeleteFilePrivate = async (req: Request, res: Response, next: NextFunction) => {
    log.info('Handling DELETE /internal/file-private request');
    const { filePath } = req.body;

    if (!filePath) {
        log.warn('No filePath provided in delete request.');
        return next(new BadRequestError('filePath is required.'));
    }

    try {
        await cloudStorageService.deleteFilePrivate(filePath);
        log.info(`File deleted from private bucket: ${filePath}`);

        res.status(200).json({
            success: true,
            message: 'File deleted successfully.'
        });
    } catch (error) {
        log.error('Error deleting file from private bucket:', error);
        next(error instanceof AppError ? error : new AppError('Failed to delete file', 500));
    }
};


// ============================================
// Gateway Balance Controllers
// ============================================

import { gatewayBalanceService } from '../../services/gateway-balance.service';

interface AuthenticatedRequest extends Request {
    user?: { userId: string; role?: string };
}

/**
 * Get current gateway balances
 * GET /settings/gateway-balances
 */
export const getGatewayBalances = async (req: Request, res: Response, next: NextFunction) => {
    log.info('Handling GET /settings/gateway-balances request');
    try {
        const balances = await gatewayBalanceService.getGatewayBalances();
        res.status(200).json({
            success: true,
            data: balances
        });
    } catch (error) {
        log.error('Error fetching gateway balances:', error);
        next(error instanceof AppError ? error : new AppError('Failed to fetch gateway balances', 500));
    }
};

/**
 * Update gateway balances (admin only)
 * PUT /settings/gateway-balances
 * Body: { nowpaymentsBalanceUSD, feexpayBalanceXAF, cinetpayBalanceXAF, notes? }
 */
export const updateGatewayBalances = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    log.info('Handling PUT /settings/gateway-balances request');

    const adminUserId = req.user?.userId;
    if (!adminUserId) {
        return next(new BadRequestError('Admin user ID is required'));
    }

    const { nowpaymentsBalanceUSD, feexpayBalanceXAF, cinetpayBalanceXAF, notes } = req.body;

    // Validate required fields
    if (nowpaymentsBalanceUSD === undefined || feexpayBalanceXAF === undefined || cinetpayBalanceXAF === undefined) {
        return next(new BadRequestError('All gateway balance fields are required: nowpaymentsBalanceUSD, feexpayBalanceXAF, cinetpayBalanceXAF'));
    }

    // Validate numeric values
    if (typeof nowpaymentsBalanceUSD !== 'number' || typeof feexpayBalanceXAF !== 'number' || typeof cinetpayBalanceXAF !== 'number') {
        return next(new BadRequestError('All balance fields must be numbers'));
    }

    try {
        const updatedBalances = await gatewayBalanceService.updateGatewayBalances(
            { nowpaymentsBalanceUSD, feexpayBalanceXAF, cinetpayBalanceXAF, notes },
            adminUserId
        );

        res.status(200).json({
            success: true,
            data: updatedBalances,
            message: 'Gateway balances updated successfully'
        });
    } catch (error) {
        log.error('Error updating gateway balances:', error);
        next(error instanceof AppError ? error : new AppError('Failed to update gateway balances', 500));
    }
};

/**
 * Get gateway balance history for auditing
 * GET /settings/gateway-balances/history
 */
export const getGatewayBalanceHistory = async (req: Request, res: Response, next: NextFunction) => {
    log.info('Handling GET /settings/gateway-balances/history request');
    const limit = parseInt(req.query.limit as string) || 50;
    // ?from/?to bound the snapshot's createdAt. ?country is validated but not
    // applied: the snapshots are SBC's gateway accounts, not a country's.
    const dates = readAdminFilters(req, res); if (!dates) return;

    try {
        const history = await gatewayBalanceService.getBalanceHistory(limit, { from: dates.from, to: dates.to });
        res.status(200).json({
            success: true,
            data: history
        });
    } catch (error) {
        log.error('Error fetching gateway balance history:', error);
        next(error instanceof AppError ? error : new AppError('Failed to fetch balance history', 500));
    }
};

/**
 * Calculate app revenue based on external balances and user liabilities
 * POST /settings/gateway-balances/calculate-revenue
 * Body: { totalUserBalanceXAF, totalUserBalanceUSD }
 */
export const calculateAppRevenue = async (req: Request, res: Response, next: NextFunction) => {
    log.info('Handling POST /settings/gateway-balances/calculate-revenue request');

    const { totalUserBalanceXAF, totalUserBalanceUSD } = req.body;

    if (totalUserBalanceXAF === undefined || totalUserBalanceUSD === undefined) {
        return next(new BadRequestError('totalUserBalanceXAF and totalUserBalanceUSD are required'));
    }

    try {
        const revenueData = await gatewayBalanceService.calculateAppRevenue(
            totalUserBalanceXAF,
            totalUserBalanceUSD
        );

        res.status(200).json({
            success: true,
            data: revenueData
        });
    } catch (error) {
        log.error('Error calculating app revenue:', error);
        next(error instanceof AppError ? error : new AppError('Failed to calculate app revenue', 500));
    }
};


// ============================================
// SBC Event Commission Controllers
// ============================================

/**
 * Get the SBC Event commission rates.
 * GET /settings/event-commissions
 * Readable by authenticated services (event-service reads it on every sale)
 * and by admins in the panel.
 */
export const getEventCommissions = async (req: Request, res: Response, next: NextFunction) => {
    log.info('Handling GET /settings/event-commissions request');
    try {
        const data = await settingsService.getEventCommissions();
        res.status(200).json({ success: true, data });
    } catch (error) {
        log.error('Error fetching event commissions:', error);
        next(error instanceof AppError ? error : new AppError('Failed to fetch event commissions', 500));
    }
};

// Range check shared by the three values. Rates are money paths: a typo here
// silently over- or under-charges every organizer, so reject rather than clamp.
const requireInRange = (label: string, value: unknown, min: number, max: number): number => {
    const n = typeof value === 'number' ? value : NaN;
    if (!Number.isFinite(n) || n < min || n > max) {
        throw new BadRequestError(`${label} must be a number between ${min} and ${max}.`);
    }
    return n;
};

/**
 * Update the SBC Event commission rates (admin only).
 * PUT /settings/event-commissions
 * Body: { primaryPct, resalePct, defaultMaxResalePricePct }
 */
export const updateEventCommissions = async (req: Request, res: Response, next: NextFunction) => {
    log.info('Handling PUT /settings/event-commissions request');

    if (!isAdminCaller(req)) {
        return next(new ForbiddenError('Admin access required.'));
    }

    try {
        const payload = {
            primaryPct: requireInRange('primaryPct', req.body?.primaryPct, 0, 0.5),
            resalePct: requireInRange('resalePct', req.body?.resalePct, 0, 0.5),
            defaultMaxResalePricePct: requireInRange('defaultMaxResalePricePct', req.body?.defaultMaxResalePricePct, 100, 300),
            // Optional: an admin page that predates paid votes keeps the current rate.
            votePct: req.body?.votePct === undefined
                ? (await settingsService.getEventCommissions()).votePct
                : requireInRange('votePct', req.body.votePct, 0, 0.5),
        };

        const data = await settingsService.updateEventCommissions(payload);
        res.status(200).json({ success: true, data, message: 'Event commissions updated successfully' });
    } catch (error) {
        log.error('Error updating event commissions:', error);
        next(error instanceof AppError ? error : new AppError('Failed to update event commissions', 500));
    }
};

// --- Watermark (free Ads Network creatives) ---
import { startWatermark, watermarkStatus, WatermarkSourceError } from '../../services/watermark.service';

/**
 * POST /settings/internal/watermark { fileId } — the SBC-banded copy of a stored
 * image or video, under a new id. An image answers ready; a video is made in the
 * background (poll GET /internal/watermark/status?fileId=).
 */
export const internalWatermark = async (req: Request, res: Response, next: NextFunction) => {
    const fileId = typeof req.body?.fileId === 'string' ? req.body.fileId.trim() : '';
    if (!fileId) return next(new BadRequestError('fileId est requis.'));
    try {
        const data = await startWatermark(fileId);
        res.status(200).json({ success: true, data });
    } catch (error) {
        if (error instanceof WatermarkSourceError) {
            return res.status(error.status).json({ success: false, message: error.message });
        }
        log.error(`Watermarking ${fileId} failed:`, error);
        next(new AppError('Le filigrane n\'a pas pu être appliqué.', 500));
    }
};

/** GET /settings/internal/watermark/status?fileId= — running | ready | failed | unknown. */
export const internalWatermarkStatus = async (req: Request, res: Response, next: NextFunction) => {
    const fileId = typeof req.query.fileId === 'string' ? req.query.fileId : '';
    if (!fileId) return next(new BadRequestError('fileId est requis.'));
    try {
        res.status(200).json({ success: true, data: await watermarkStatus(fileId) });
    } catch (error) {
        next(error instanceof AppError ? error : new AppError('Statut du filigrane indisponible.', 500));
    }
};
