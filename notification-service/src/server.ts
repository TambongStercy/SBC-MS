import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import connectDB from './database/connection';
import config from './config';
import apiRoutes from './api/routes';
import { notificationProcessor } from './jobs/notificationProcessor';
import { queueService } from './services/queue.service';
import logger from './utils/logger';
import { initializeWhatsAppConfig } from './utils/whatsapp-config-initializer';
import { startRelanceEnrollmentJob } from './jobs/relance-enrollment.job';
import { startRelanceSenderJob } from './jobs/relance-sender.job';
import cron from 'node-cron';
import { runBounceMailboxPass } from './services/bounce-mailbox.service';
import { flushDuePushes } from './services/push.service';
import { sweepInterruptedBalancePurchases } from './services/relance-balance-purchase.service';

// Create Express server
const app = express();

// Apply middleware
app.use(helmet()); // Security headers
app.use(cors()); // Cross-origin resource sharing
app.use(express.json({ limit: '50mb' })); // Parse JSON request body with increased limit
app.use(express.urlencoded({ extended: true, limit: '50mb' })); // Parse URL-encoded request body with increased limit

// Set up logging
if (config.nodeEnv !== 'test') {
    app.use(morgan(config.nodeEnv === 'development' ? 'dev' : 'combined'));
}

// API Routes
// Mount the main router
app.use('/api', apiRoutes);

// Health check endpoint
app.get('/health', (req, res) => {
    res.status(200).json({
        status: 'ok',
        service: 'notification-service',
        timestamp: new Date().toISOString()
    });
});

// Basic Route
app.get('/', (req, res) => {
    res.status(200).json({
        status: 'ok',
        service: 'notification-service',
        timestamp: new Date().toISOString(),
        ip: req.ip
    });
});

// Error handling middleware
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    logger.error(`[Server] Uncaught error: ${err.message}`);

    const statusCode = err.statusCode || 500;
    const message = err.message || 'An unexpected error occurred';

    res.status(statusCode).json({
        success: false,
        message,
        error: config.nodeEnv === 'development' ? err.stack : undefined
    });
});

// Start server
const PORT = config.port;

async function startServer() {
    try {
        // Initialize WhatsApp configuration
        initializeWhatsAppConfig();

        // Connect to MongoDB
        await connectDB();

        // Start notification processor
        notificationProcessor.start();

        // Start relance cron jobs in the background: the first enrollment pass goes through every
        // parrain and takes about a minute on prod. Awaiting it here kept the port closed that long
        // after every restart, and members' bell/inbox calls failed meanwhile (2026-11-30: ~2,700
        // refused calls across the day's restarts). Order kept: enrollment first, sender 3 s later.
        void (async () => {
            await startRelanceEnrollmentJob();
            setTimeout(() => {
                startRelanceSenderJob();
            }, 3000);
            logger.info('[Server] Relance cron jobs initialized');
        })().catch(err => logger.error('[Server] Relance jobs failed to start:', err));

        // Relance packs bought with the SBC balance and interrupted between the
        // debit and the crediting: credited ones are kept, the rest refunded.
        cron.schedule('*/10 * * * *', () => {
            sweepInterruptedBalancePurchases().catch(err => logger.error('[Server] Relance balance purchase sweep failed:', err));
        });

        // Pushes held through the night (quiet hours) go out from 07:00 Douala time.
        cron.schedule('*/5 * * * *', () => { flushDuePushes().catch(err => logger.error('[Server] Push flush failed:', err)); });

        // Bounce reports from our own mail server feed the suppression list.
        if (config.email.bounceMailbox.enabled) {
            // Every 2 min: a sign-up with a dead address gets the welcome email,
            // the code and a resend within minutes, each one a bounce.
            cron.schedule('*/2 * * * *', runBounceMailboxPass);
            logger.info('[Server] Bounce mailbox reader scheduled (every 2 min)');
        }

        // Start Express server
        app.listen(PORT, () => {
            logger.info(`[Server] Notification service running on port ${PORT}`);
            logger.info(`[Server] Environment: ${config.nodeEnv}`);
        });

        // Handle shutdown
        const gracefulShutdown = async () => {
            logger.info('[Server] Shutting down gracefully...');

            // Stop notification processor
            notificationProcessor.stop();

            // Shutdown queue service
            await queueService.shutdown();

            // Close server
            process.exit(0);
        };

        // Signal handlers
        process.on('SIGTERM', gracefulShutdown);
        process.on('SIGINT', gracefulShutdown);
    } catch (error) {
        logger.error(`[Server] Failed to start server: ${error}`);
        process.exit(1);
    }
}

// Start the server if this file is run directly
if (require.main === module) {
    startServer();
}

// Export for testing
export default app;