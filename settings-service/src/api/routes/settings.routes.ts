import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import config from '../../config';
import {
    getSettings,
    getWinnerVipLink,
    updateSettings,
    uploadCompanyLogo,
    uploadTermsPdf,
    uploadPresentationVideo,
    uploadPresentationPdf,
    getFileFromDrive,
    getThumbnailFromDrive,
    uploadGenericFile,
    internalUploadFile,
    internalUploadFilePrivate,
    internalGetSignedUrl,
    internalGetSignedUrls,
    internalDeleteFilePrivate,
    internalDeleteFile,
    internalWatermark,
    internalWatermarkStatus,
    getFormations,
    addFormation,
    updateFormation,
    removeFormation,
    getAdminBalance,
    // Gateway balance controllers
    getGatewayBalances,
    updateGatewayBalances,
    getGatewayBalanceHistory,
    calculateAppRevenue,
    // SBC Event commissions
    getEventCommissions,
    updateEventCommissions
} from '../controllers/settings.controller';
import { upload } from '../middleware/multer.config'; // Import the configured Multer instance
import authenticate from '../middleware/auth.middleware'; // Standard auth for settings management
import { authenticateServiceRequest, requireAdmin } from '../middleware/auth.middleware'; // Assume it's exported from the main auth file

const router = express.Router();
const internalRouter = express.Router(); // Router for internal service calls

// Define CORS options based on config
const corsOptions = {
    origin: config.cors.allowedOrigins, // Use the same origins as global config
    methods: ['GET'], // Only GET is needed for these public routes
};

// Define a no-op middleware for non-production environments
const noOpMiddleware = (req: Request, res: Response, next: NextFunction) => next();

// Conditionally select the CORS middleware
const conditionalCors = config.nodeEnv === 'production' ? cors(corsOptions) : noOpMiddleware;

// GET /settings/files/:fileId - Proxy route for accessing uploaded files (e.g., logo)
// Apply CORS middleware conditionally
router.get('/files/:fileId', conditionalCors, getFileFromDrive);

// GET /settings/thumbnails/:fileId - Proxy route for accessing Drive thumbnails
// Apply CORS middleware conditionally
router.get('/thumbnails/:fileId', conditionalCors, getThumbnailFromDrive);

// GET /settings - Retrieve current settings
router.get('/', getSettings);

// POST /settings/files/upload - Upload a generic file (potentially for direct admin use? keep for now)
// Uses the standard user/admin authentication
router.post('/files/upload', upload.single('file'), uploadGenericFile);

// GET /settings/event-commissions - SBC Event commission rates.
// Two kinds of caller: event-service (service secret, on every ticket sale)
// and the admin panel (user JWT). Registered before the blanket `authenticate`
// below so the service-secret branch is reachable.
const serviceOrUserAuth = (req: Request, res: Response, next: NextFunction) => {
    const token = (req.headers.authorization || '').split(' ')[1];
    if (token && token === config.services.serviceSecret) return next();
    return authenticate(req, res, next);
};
router.get('/event-commissions', serviceOrUserAuth, getEventCommissions);

// --- Internal Service Routes ---
// Prefix with /internal and use service-specific authentication
internalRouter.use(authenticateServiceRequest); // Apply service-to-service auth middleware

// POST /settings/internal/upload - Upload a file from another service (public bucket)
// Uses Multer to handle the file and expect folderName in body
internalRouter.post('/upload', upload.single('file'), internalUploadFile);

// POST /settings/internal/upload-private - Upload file to PRIVATE bucket (for status/stories)
internalRouter.post('/upload-private', upload.single('file'), internalUploadFilePrivate);

// POST /settings/internal/signed-url - Generate signed URL for private file
internalRouter.post('/signed-url', internalGetSignedUrl);

// POST /settings/internal/signed-urls - Generate multiple signed URLs (batch)
internalRouter.post('/signed-urls', internalGetSignedUrls);

// DELETE /settings/internal/file-private - Delete file from private bucket
internalRouter.delete('/file-private', internalDeleteFilePrivate);
internalRouter.delete('/file', internalDeleteFile);

// Free Ads Network creatives: the SBC band, burned in (image now, video in the background)
internalRouter.post('/watermark', internalWatermark);
internalRouter.get('/watermark/status', internalWatermarkStatus);

// GET /settings/internal/winner-vip-link - the Pack Winner VIP WhatsApp group link
internalRouter.get('/winner-vip-link', getWinnerVipLink);

// Mount the internal router
router.use('/internal', internalRouter);

// Apply authentication middleware to all subsequent settings routes
// Below: admin screens only. Until 2026-11-16 only PUT / checked the role, so any
// signed-in member could replace the logo, the CGU, formations or the gateway balances.
router.use(authenticate);

// PUT /settings - Update non-file settings (URLs, etc.)
router.put('/', requireAdmin, updateSettings);

// POST /settings/logo - Upload/Update company logo
// Multer middleware processes the 'companyLogo' field from the form-data
router.post('/logo', requireAdmin, upload.single('companyLogo'), uploadCompanyLogo);

// POST /settings/terms-pdf - Upload/Update terms PDF
// Multer middleware processes the 'termsPdf' field from the form-data
router.post('/terms-pdf', requireAdmin, upload.single('termsPdf'), uploadTermsPdf);

// POST /settings/presentation-video - Upload/Update presentation video
// Multer middleware processes the 'presentationVideo' field from the form-data
router.post('/presentation-video', requireAdmin, upload.single('presentationVideo'), uploadPresentationVideo);

// POST /settings/presentation-pdf - Upload/Update presentation PDF
// Multer middleware processes the 'presentationPdf' field from the form-data
router.post('/presentation-pdf', requireAdmin, upload.single('presentationPdf'), uploadPresentationPdf);

// --- Formations Routes ---
router.get('/formations', getFormations);
router.post('/formations', requireAdmin, addFormation);
router.put('/formations/:formationId', requireAdmin, updateFormation);
router.delete('/formations/:formationId', requireAdmin, removeFormation);

// --- Add Admin Balance Route ---
// This route should be behind authentication for admin users.
router.get('/stats/admin-balance', requireAdmin, getAdminBalance);

// --- Gateway Balance Routes ---
// For admin to enter external payment gateway balances and calculate revenue
router.get('/gateway-balances', requireAdmin, getGatewayBalances);
router.put('/gateway-balances', requireAdmin, updateGatewayBalances);
router.get('/gateway-balances/history', requireAdmin, getGatewayBalanceHistory);
router.post('/gateway-balances/calculate-revenue', requireAdmin, calculateAppRevenue);

// --- SBC Event Commission Routes ---
// PUT is admin-only (role checked in the controller); GET is registered above.
router.put('/event-commissions', requireAdmin, updateEventCommissions);

export default router; 