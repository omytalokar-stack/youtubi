import { Router } from 'express';
import mongoose from 'mongoose';
import { getNotificationsSummary } from '../services/notificationsService.js';

export function createHealthRouter({
  isDatabaseConnected = () => mongoose.connection.readyState === 1,
  getSummary = getNotificationsSummary,
  commit = process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || null
} = {}) {
  const router = Router();

  router.get('/api/health', async (req, res) => {
    const connected = isDatabaseConnected();
    let notifications;
    let error = '';

    if (!connected) {
      error = 'MongoDB is disconnected; scheduled checks are paused.';
    } else {
      try {
        notifications = await getSummary();
        if (!notifications) throw new Error('Notification summary returned no data.');
      } catch (summaryError) {
        error = summaryError instanceof Error ? summaryError.message : String(summaryError);
        if (!error) error = 'Notification summary failed without an error message.';
      }
    }

    const healthy = connected && !error;
    res.set('Cache-Control', 'no-store').status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'unavailable',
      service: 'Dimag AI V2',
      database: connected ? 'connected' : 'disconnected',
      commit,
      ...(notifications ? { notifications } : {}),
      ...(error ? { error } : {})
    });
  });

  return router;
}
