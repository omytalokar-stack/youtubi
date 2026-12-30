import 'dotenv/config';
import express from 'express';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from './config/db.js';
import { createCorsMiddleware } from './config/cors.js';
import youtubeRoutes from './routes/youtubeRoutes.js';
import analyticsRoutes from './routes/analyticsRoutes.js';
import channelRoutes from './routes/channelRoutes.js';
import automationRoutes from './routes/automationRoutes.js';
import instagramRoutes from './routes/instagramRoutes.js';
import notificationRoutes from './routes/notificationRoutes.js';
import competitorRoutes from './routes/competitorRoutes.js';
import clipBridgeRoutes from './routes/clipBridgeRoutes.js';
import { purgeStaleRenderLocks, runScheduledTrigger } from './services/queueWorkerService.js';
import { createHealthRouter } from './routes/healthRoutes.js';
import { processInstagramStagedReels, runInstagramScheduledTrigger } from './services/instagramService.js';
import { createApiRateLimiter } from './middleware/rateLimiter.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(createCorsMiddleware());
app.use(express.json({ limit: '1mb' }));
app.use(createApiRateLimiter());
app.use(createHealthRouter());
app.use((req, res, next) => {
  if (mongoose.connection.readyState === 1) return next();
  return res.status(503).json({
    error: 'Database is unavailable. Check MONGODB_URI and Atlas network access; channel data cannot be loaded.'
  });
});
app.use('/api/youtube', youtubeRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api', channelRoutes);
app.use('/api/automation', automationRoutes);
app.use('/api/instagram', instagramRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/competitors', competitorRoutes);
app.use('/api/clip-bridge', clipBridgeRoutes);
app.use((req, res) => res.status(404).json({ error: 'Route not found.' }));
app.use((error, req, res, next) => {
  console.error(error);
  if (res.headersSent) return next(error);
  res.status(error.status || 500).json({ error: error.message || 'Internal server error.' });
});

const port = Number(process.env.PORT || 4000);
let server;
let shuttingDown = false;
let scheduledWorkerTimer;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`Received ${signal}; shutting down Dimag AI V2.`);
  if (scheduledWorkerTimer) clearInterval(scheduledWorkerTimer);
  if (server) await new Promise((resolve) => server.close(resolve));
  await disconnectDatabase();
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    shutdown(signal).catch((error) => {
      console.error('Unable to shut down cleanly:', error.message);
      process.exitCode = 1;
    });
  });
}

async function startServer() {
  if (mongoose.connection.readyState === 1) {
    try {
      await purgeStaleRenderLocks();
    } catch (error) {
      console.error('Unable to purge stale render locks during startup:', error.message);
    }
  }
  server = app.listen(port, () => console.info(`Dimag AI V2 API listening on ${port}.`));
  scheduledWorkerTimer = setInterval(() => {
    if (mongoose.connection.readyState !== 1) return;
    (async () => {
      try {
        await purgeStaleRenderLocks();
      } catch (error) {
        console.error('Unable to purge stale render locks before scheduled worker check:', error.message);
        return;
      }
      try {
        await runScheduledTrigger();
      } catch (error) {
        console.error('Internal scheduled worker check failed:', error);
      }
    })();
    runInstagramScheduledTrigger().catch((error) => {
      console.error('Internal Instagram scheduled worker check failed:', error);
    });
    processInstagramStagedReels().catch((error) => {
      console.error('Internal Instagram Reel preparation failed:', error);
    });
  }, 10 * 1000);
  scheduledWorkerTimer.unref();
}

connectDatabase().catch((error) => {
  console.error('Database unavailable; starting API in read-disabled mode:', error.message);
}).then(() => startServer()).catch((startupError) => {
  console.error('Unable to start the API server:', startupError.message);
  process.exitCode = 1;
});

export default app;
