import axios from 'axios';
import config from '../../config';
import logger from '../../utils/logger';
import { AppError } from '../../utils/errors';

const log = logger.getLogger('SettingsServiceClient');

const client = axios.create({
    baseURL: config.services.settingsService,
    timeout: 30000,
    headers: { 'X-Service-Secret': config.services.serviceSecret },
});

/**
 * Fetches a campaign creative so it can be perceptually hashed.
 *
 * Returns null instead of throwing: a creative we cannot fetch must degrade the
 * media check to "unknown", never fail a verification. Diffuseurs should not lose
 * a day because our file storage was briefly unreachable.
 */
export const downloadFile = async (fileId: string): Promise<Buffer | null> => {
    try {
        const { data } = await client.get(`/settings/files/${fileId}`, {
            responseType: 'arraybuffer',
            // Campaign creatives are flyers and short videos; anything larger is
            // not something we want to hold in memory during a verification.
            maxContentLength: 25 * 1024 * 1024,
        });
        return Buffer.from(data);
    } catch (err) {
        log.warn(`Could not fetch file ${fileId} from settings-service: ${(err as Error).message}`);
        return null;
    }
};

/**
 * Remove a stored file we own the lifecycle of.
 *
 * Returns whether it is gone rather than throwing: the caller is a sweep, and one
 * unreachable file must not stop it clearing the rest. It simply comes back
 * around next run.
 */
export const deleteFile = async (fileId: string): Promise<boolean> => {
    try {
        await client.delete('/settings/internal/file', { data: { fileId } });
        return true;
    } catch (err) {
        log.warn(`Could not delete file ${fileId} via settings-service: ${(err as Error).message}`);
        return false;
    }
};

// settings-service's /internal routes take the secret as a Bearer token; the
// X-Service-Secret header set on this client is not what they read.
const internalAuth = { Authorization: `Bearer ${config.services.serviceSecret}`, 'X-Service-Name': 'advertising-service' };

export type WatermarkStart = { fileId: string; mimeType: string; mediaType: 'image' | 'video'; ready: boolean };

/**
 * Asks settings-service for the SBC-banded copy of an uploaded creative. Throws:
 * a free ad must never be created around an un-banded creative. A 4xx carries
 * settings-service's own message (file missing, too big, not an image/video).
 */
export const requestWatermark = async (sourceFileId: string): Promise<WatermarkStart> => {
    try {
        const { data } = await client.post('/settings/internal/watermark', { fileId: sourceFileId }, {
            headers: internalAuth,
            // An image is banded inside the request (about a second); a video only starts.
            timeout: 60000,
        });
        return data.data as WatermarkStart;
    } catch (err: any) {
        const status = err?.response?.status;
        const message = err?.response?.data?.message;
        if (status && status < 500 && message) throw new AppError(message, 400);
        log.error(`Watermark request for ${sourceFileId} failed: ${err?.message}`);
        throw new AppError('Le filigrane SBC n\'a pas pu être appliqué. Réessayez dans un instant.', 503);
    }
};

/** running | ready | failed | unknown (job lost: ask again). Null when settings-service cannot answer. */
export const getWatermarkStatus = async (fileId: string): Promise<{ state: string; error?: string } | null> => {
    try {
        const { data } = await client.get('/settings/internal/watermark/status', {
            params: { fileId },
            headers: internalAuth,
            timeout: 10000,
        });
        return data.data;
    } catch (err) {
        log.warn(`Watermark status for ${fileId} unavailable: ${(err as Error).message}`);
        return null;
    }
};
