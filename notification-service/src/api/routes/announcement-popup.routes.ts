import { Router, Response } from 'express';
import mongoose from 'mongoose';
import { authenticate, AuthenticatedRequest } from '../middleware/auth.middleware';
import { markPopupSeen, popupFor } from '../../services/announcement-popup.service';
import logger from '../../utils/logger';

const log = logger.getLogger('AnnouncementPopupRoutes');

/**
 * The announcement popup in the member app.
 * Base path: /api/notifications/announcements
 */
const router = Router();
router.use(authenticate);

/** The announcement to show this member now, or null. */
router.get('/popup', async (req: AuthenticatedRequest, res: Response) => {
    try {
        res.status(200).json({ success: true, data: { popup: await popupFor(req.user!.userId) } });
    } catch (error) {
        log.error(`Popup lookup failed: ${(error as Error)?.message ?? error}`);
        res.status(500).json({ success: false, message: 'Annonce indisponible.' });
    }
});

/** Closed, or opened ({ opened: true }): it does not come back. */
router.post('/:id/seen', async (req: AuthenticatedRequest, res: Response) => {
    if (!mongoose.isValidObjectId(req.params.id)) { res.status(400).json({ success: false, message: 'Annonce inconnue.' }); return; }
    try {
        await markPopupSeen(req.user!.userId, req.params.id, req.body?.opened === true);
        res.status(200).json({ success: true });
    } catch (error) {
        log.error(`Popup seen failed: ${(error as Error)?.message ?? error}`);
        res.status(500).json({ success: false, message: 'Réessayez.' });
    }
});

export default router;
