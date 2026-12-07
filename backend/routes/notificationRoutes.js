import { Router } from 'express';
import { getNotificationsSummary } from '../services/notificationsService.js';

export function createNotificationRouter({ getSummary = getNotificationsSummary } = {}) {
  const router = Router();
  router.get('/summary', async (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store').json(await getSummary());
    } catch (error) {
      next(error);
    }
  });
  return router;
}

export default createNotificationRouter();
