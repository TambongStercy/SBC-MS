import dotenv from 'dotenv';
import path from 'path';

/**
 * support-service configuration (CONTRACT.md §6).
 *
 * The service refuses to start without its secrets: an agent desk signed with
 * a default secret, or a TOTP store encrypted with a missing key, is worse
 * than no desk at all.
 */

const env = process.env.NODE_ENV || 'development';
if (env !== 'test') {
    // dotenv never overwrites already-set vars, so .env.<NODE_ENV> wins and .env fills gaps.
    dotenv.config({ path: path.resolve(__dirname, `../../.env.${env}`) });
    dotenv.config({ path: path.resolve(__dirname, '../../.env') });
}

export class ConfigError extends Error {}

const ensureNoTrailingSlash = (u: string) => u.replace(/\/+$/, '');

const intEnv = (name: string, def: number): number => {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return def;
    const n = parseInt(raw, 10);
    if (Number.isNaN(n)) throw new ConfigError(`${name} must be an integer`);
    return n;
};

const required = (name: string, missing: string[]): string => {
    const v = (process.env[name] || '').trim();
    if (!v) missing.push(name);
    return v;
};

function load() {
    const nodeEnv = env;
    const isProd = nodeEnv === 'production';
    const missing: string[] = [];

    const supportJwtSecret = required('SUPPORT_JWT_SECRET', missing);
    const totpEncKeyRaw = required('TOTP_ENC_KEY', missing);
    const serviceSecret = required('SERVICE_SECRET', missing);
    const memberJwtSecret = required('JWT_SECRET', missing);
    if (missing.length) {
        throw new ConfigError(`support-service refuses to start: missing ${missing.join(', ')}`);
    }

    const totpEncKey = Buffer.from(totpEncKeyRaw, 'base64');
    if (totpEncKey.length !== 32) {
        throw new ConfigError('TOTP_ENC_KEY must be 32 bytes, base64-encoded (openssl rand -base64 32)');
    }
    if (supportJwtSecret.length < 32) {
        throw new ConfigError('SUPPORT_JWT_SECRET must be at least 32 characters');
    }
    if (supportJwtSecret === memberJwtSecret) {
        throw new ConfigError('SUPPORT_JWT_SECRET must differ from JWT_SECRET');
    }

    const mongoUri = process.env.MONGODB_URI || (isProd ? '' : 'mongodb://localhost:27017/sbc_support_dev');
    if (!mongoUri) throw new ConfigError('support-service refuses to start: missing MONGODB_URI');

    const publicUrl = ensureNoTrailingSlash(process.env.SUPPORT_PUBLIC_URL || (isProd ? '' : 'http://localhost:5174'));
    if (!publicUrl) throw new ConfigError('support-service refuses to start: missing SUPPORT_PUBLIC_URL');

    const allowedOrigins = (process.env.SUPPORT_ALLOWED_ORIGINS || publicUrl)
        .split(',').map((o) => ensureNoTrailingSlash(o.trim())).filter(Boolean);

    // Secure cookies are mandatory outside local development.
    const cookieSecure = (process.env.COOKIE_SECURE ?? 'true') !== 'false' || isProd;

    const port = intEnv('PORT', 3012);

    return {
        nodeEnv,
        isProd,
        isTest: nodeEnv === 'test',
        port,
        serviceName: 'support-service',
        mongoUri,
        redis: {
            url: process.env.REDIS_URL || 'redis://localhost:6379',
            // Prod and preprod share one Redis on the host: keep their keys apart.
            keyPrefix: process.env.REDIS_KEY_PREFIX || `sbc-support:${nodeEnv}:`,
        },
        logLevel: process.env.LOG_LEVEL || (nodeEnv === 'test' ? 'silent' : 'info'),
        secrets: {
            supportJwt: supportJwtSecret,
            memberJwt: memberJwtSecret,
            service: serviceSecret,
            totpEncKey,
        },
        auth: {
            accessTtlSec: 15 * 60,
            idleTimeoutMs: 30 * 60 * 1000,
            absoluteTimeoutMs: 12 * 60 * 60 * 1000,
            challengeTtlSec: 5 * 60,
            reauthTtlSec: 5 * 60,
            activationTtlMs: 48 * 60 * 60 * 1000,
            /** Every login answer takes at least this long (no timing oracle). */
            loginMinMs: intEnv('LOGIN_MIN_MS', 700),
            cookieSecure,
            audience: 'sbc-support',
            issuer: 'sbc-support',
        },
        cookies: {
            access: 'sbc_sup_at',
            refresh: 'sbc_sup_rt',
            csrf: 'sbc_sup_csrf',
            accessPath: '/api/support/desk',
            refreshPath: '/api/support/desk/auth',
        },
        publicUrl,
        allowedOrigins,
        services: {
            user: ensureNoTrailingSlash(process.env.USER_SERVICE_URL || 'http://localhost:3001'),
            payment: ensureNoTrailingSlash(process.env.PAYMENT_SERVICE_URL || 'http://localhost:3003'),
            advertising: ensureNoTrailingSlash(process.env.ADVERTISING_SERVICE_URL || 'http://localhost:3010'),
            notification: ensureNoTrailingSlash(process.env.NOTIFICATION_SERVICE_URL || 'http://localhost:3002'),
            /** Security plan Phase 4: the fraud engine (internal only). Empty: the member card says it is not connected. */
            risk: ensureNoTrailingSlash(process.env.RISK_SERVICE_URL || ''),
            /** SBC Invest (internal only). Empty: no « SBC Invest » on the member card. */
            invest: ensureNoTrailingSlash(process.env.INVEST_SERVICE_URL || ''),
            timeoutMs: intEnv('SERVICE_TIMEOUT_MS', 8000),
        },
        /**
         * LiveKit, for live delivery of ticket events (new message, status…) to the
         * member app and the agent app. Optional: without it both apps poll.
         * LIVEKIT_URL is what browsers connect to (wss://…); LIVEKIT_HTTP_URL, if
         * set, is how this service reaches the server API (default: LIVEKIT_URL
         * with ws→http).
         */
        livekit: {
            url: ensureNoTrailingSlash(process.env.LIVEKIT_URL || ''),
            httpUrl: ensureNoTrailingSlash(process.env.LIVEKIT_HTTP_URL || (process.env.LIVEKIT_URL || '').replace(/^ws(s?):\/\//, 'http$1://')),
            apiKey: process.env.LIVEKIT_API_KEY || '',
            apiSecret: process.env.LIVEKIT_API_SECRET || '',
        },
        /**
         * KYC level 3 (ID document + selfie, 2026-11-22): the kyc-worker on the secondary server
         * stores the images (encrypted, deleted 30 days after the decision) and runs the face
         * checks. Signed requests (same KYC_SHARED_SECRET as risk-service). Off without both.
         */
        kyc: {
            url: ensureNoTrailingSlash(process.env.KYC_WORKER_URL || ''),
            secret: (process.env.KYC_SHARED_SECRET || '').length >= 32 ? process.env.KYC_SHARED_SECRET! : '',
            timeoutMs: intEnv('KYC_TIMEOUT_MS', 20000),
        },
        /** Phone notifications for new requests (ntfy); off without url + topic. */
        ntfy: {
            url: ensureNoTrailingSlash(process.env.NTFY_URL || ''),
            topic: process.env.NTFY_TOPIC || '',
            token: process.env.NTFY_TOKEN || '',
        },
        /** Self-hosted OpenReplay dashboard (e.g. https://replay.sniperbuisnesscenter.com); replays on tickets are off without it. */
        openreplay: {
            dashboardUrl: ensureNoTrailingSlash(process.env.OPENREPLAY_DASHBOARD_URL || ''),
            /** The OpenReplay project the member app records into (2 = « SBC preprod », 1 = « SBC membres »). */
            projectId: intEnv('OPENREPLAY_PROJECT_ID', 0),
            /** A dedicated OpenReplay member account (not an agent's): lists a member's recordings and live sessions. */
            apiEmail: process.env.OPENREPLAY_API_EMAIL || '',
            apiPassword: process.env.OPENREPLAY_API_PASSWORD || '',
            timeoutMs: intEnv('OPENREPLAY_TIMEOUT_MS', 8000),
            /** How long a desk « Assistance en direct » lets that agent ask the member for control. */
            assistGrantMinutes: intEnv('ASSIST_GRANT_MINUTES', 30),
        },
        deepseek: {
            apiKey: process.env.DEEPSEEK_API_KEY || '',
            model: process.env.DEEPSEEK_MODEL || 'deepseek-chat',
            baseUrl: ensureNoTrailingSlash(process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com'),
            // USD per million tokens, used to keep the monthly budget.
            priceInPerM: parseFloat(process.env.DEEPSEEK_PRICE_IN_PER_M || '0.27'),
            priceOutPerM: parseFloat(process.env.DEEPSEEK_PRICE_OUT_PER_M || '1.10'),
        },
        r2: {
            accountId: process.env.R2_ACCOUNT_ID || '',
            // Local development only: an S3-compatible store (MinIO). Empty in prod = R2.
            endpoint: ensureNoTrailingSlash(process.env.R2_ENDPOINT || ''),
            accessKeyId: process.env.R2_ACCESS_KEY_ID || '',
            secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || '',
            // Private bucket for ticket attachments (presigned URLs only).
            privateBucket: process.env.R2_PRIVATE_BUCKET || 'sbc-support-private',
            keyPrefix: process.env.R2_SUPPORT_PREFIX || 'support/attachments',
        },
        memberAppUrl: ensureNoTrailingSlash(process.env.MEMBER_APP_URL || 'https://sniperbuisnesscenter.com'),
        jobsEnabled: (process.env.JOBS_ENABLED || 'true') !== 'false',
    };
}

export type Config = ReturnType<typeof load>;

const config: Config = load();

export default config;
