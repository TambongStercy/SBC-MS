import express from 'express';
import mongoose from 'mongoose';
import { config } from './config';
import { connectDB } from './lib/db';
import { childLogger } from './lib/logger';
import { routes } from './api/routes';
import { startJobs, stopJobs } from './services/jobs';
import { InvestAccount, InvestHolding, InvestPurchase } from './database/models';
import { httpMetrics, metricsHandler } from './utils/metrics';

const log = childLogger('Server');

export function createApp() {
    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', 'loopback');
    app.use(httpMetrics);
    app.get('/metrics', (req, res) => { void metricsHandler(req, res); });
    app.use(express.json({ limit: '64kb' }));
    app.use(routes());
    app.use((_req, res) => res.status(404).json({ success: false, message: 'Not found' }));
    app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        if (err?.type === 'entity.parse.failed') { res.status(400).json({ success: false, message: 'Requête invalide.' }); return; }
        log.error({ message: err?.message }, 'request failed');
        res.status(500).json({ success: false, message: 'Erreur interne' });
    });
    return app;
}

async function main() {
    await connectDB();
    // The unique indexes are what keep purchases and holdings single: build them before serving.
    await Promise.all([InvestAccount.syncIndexes(), InvestHolding.syncIndexes(), InvestPurchase.syncIndexes()]);
    const server = createApp().listen(config.port, () => log.info({ port: config.port, salesMode: config.sales.mode }, 'invest-service listening'));
    startJobs();

    const shutdown = (signal: string) => {
        log.warn({ signal }, 'shutting down');
        stopJobs();
        server.close(async () => {
            await mongoose.disconnect().catch(() => undefined);
            process.exit(0);
        });
        setTimeout(() => process.exit(1), 10_000).unref();
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
    main().catch((err) => { log.error({ message: err?.message }, 'fatal startup error'); process.exit(1); });
}
