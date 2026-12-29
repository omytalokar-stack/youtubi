import { createHmac, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import CompetitorInsight from '../models/CompetitorInsight.js';
import {
  COMPETITOR_CHANNEL_ID_PATTERN, MAX_COMPETITORS, MAX_SEED_KEYWORDS,
  analyzeCompetitorChannel, applyAutomatedCompetitorRecommendations, applyCompetitorSeo,
  discoverCompetitors, ensureCompetitorConfig, getCompetitorInsights, getIstScanTime,
  resolveCompetitorChannelIds, updateCompetitorConfig, verifyConnectedChannel
} from '../services/competitor_engine.js';
import { listConnectedChannels } from '../services/youtubeService.js';

const jobs = new Map();
const discoveryJobs = new Map();
const CRON_RETRY_LOCK_MS = 15 * 60 * 1000;

function secretsMatch(supplied, expected) {
  if (typeof supplied !== 'string' || !expected) return false;
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function claimCronScan(channelId, todayIst, attemptedAt) {
  const staleAttemptBefore = new Date(attemptedAt.getTime() - CRON_RETRY_LOCK_MS);
  const result = await CompetitorInsight.updateOne(
    {
      channel_id: channelId,
      record_type: 'config',
      last_successful_scan_date_ist: { $ne: todayIst },
      $or: [
        { analysis_status: { $ne: 'running' } },
        { last_scan_attempt_at: { $lte: staleAttemptBefore } },
        { last_scan_attempt_at: null },
        { last_scan_attempt_at: { $exists: false } }
      ]
    },
    {
      $set: {
        analysis_status: 'running',
        analysis_started_at: attemptedAt,
        last_scan_attempt_at: attemptedAt,
        analysis_error: ''
      }
    }
  );
  return (result.matchedCount ?? result.n ?? 0) > 0;
}

function createCompetitorRouter(dependencies = {}) {
  const router = Router();
  const connected = dependencies.verifyConnectedChannel || verifyConnectedChannel;
  const ensureConfig = dependencies.ensureCompetitorConfig || ensureCompetitorConfig;
  const updateConfig = dependencies.updateCompetitorConfig || updateCompetitorConfig;
  const getInsights = dependencies.getCompetitorInsights || getCompetitorInsights;
  const analyze = dependencies.analyzeCompetitorChannel || analyzeCompetitorChannel;
  const discover = dependencies.discoverCompetitors || discoverCompetitors;
  const applySeo = dependencies.applyCompetitorSeo || applyCompetitorSeo;
  const applyAutomatedRecommendations = dependencies.applyAutomatedCompetitorRecommendations ||
    applyAutomatedCompetitorRecommendations;
  const resolveIds = dependencies.resolveCompetitorChannelIds || resolveCompetitorChannelIds;
  const connectedChannels = dependencies.listConnectedChannels || listConnectedChannels;
  const currentTime = dependencies.now || (() => new Date());
  const claimScan = dependencies.claimCronScan || claimCronScan;
  const onCronComplete = dependencies.onCronComplete || (() => {});
  const setAnalysisStatus = dependencies.setAnalysisStatus || ((channelId, update) => CompetitorInsight.updateOne(
    { channel_id: channelId, record_type: 'config' },
    { $set: update }
  ));

  async function runDiscovery(channelId, options = {}) {
    if (discoveryJobs.has(channelId)) return discoveryJobs.get(channelId);
    const job = Promise.resolve().then(() => discover(channelId, options));
    discoveryJobs.set(channelId, job);
    try {
      return await job;
    } finally {
      if (discoveryJobs.get(channelId) === job) discoveryJobs.delete(channelId);
    }
  }

  function validChannel(req, res, next) {
    const { channel_id: channelId } = req.params;
    if (!COMPETITOR_CHANNEL_ID_PATTERN.test(channelId)) {
      return res.status(400).json({ error: 'Invalid YouTube channel ID.' });
    }
    return connected(channelId).then((exists) => {
      if (!exists) return res.status(404).json({ error: 'YouTube channel is not connected.' });
      return next();
    }).catch(next);
  }

  async function runAnalysis(channelId, {
    autoApply = false,
    autoDiscover = false,
    successfulScanDateIst
  } = {}) {
    if (jobs.has(channelId)) return jobs.get(channelId);
    const job = (async () => {
      try {
        const startedAt = currentTime();
        await setAnalysisStatus(channelId, {
          analysis_status: 'running',
          analysis_started_at: startedAt,
          last_scan_attempt_at: startedAt,
          analysis_error: ''
        });
        if (autoDiscover) {
          const config = await ensureConfig(channelId);
          if (!config) throw new Error('Connected channel competitor configuration was not found.');
          const manualIds = config.manual_competitor_channel_ids || config.competitor_channel_ids || [];
          if (config?.auto_discover_competitors !== false &&
              (autoDiscover === 'always' || !manualIds.length ||
                !Array.isArray(config.competitor_channel_ids) || config.competitor_channel_ids.length < 5)) {
            await runDiscovery(channelId);
          }
        }
        const report = await analyze(channelId);
        if (autoApply) await applyAutomatedRecommendations(channelId, report);
        await setAnalysisStatus(channelId, {
          analysis_status: 'completed',
          analysis_error: '',
          ...(successfulScanDateIst ? { last_successful_scan_date_ist: successfulScanDateIst } : {})
        });
        return report;
      } catch (error) {
        try {
          await setAnalysisStatus(channelId, {
            analysis_status: 'failed', analysis_error: error.message || 'Analysis failed.'
          });
        } catch (statusError) {
          console.error(`Unable to save failed competitor scan status for ${channelId}:`, statusError.message);
        }
        throw error;
      } finally {
        jobs.delete(channelId);
      }
    })();
    jobs.set(channelId, job);
    return job;
  }

  router.get('/:channel_id/config', validChannel, async (req, res, next) => {
    try {
      const config = await ensureConfig(req.params.channel_id);
      if (!config) return res.status(404).json({ error: 'Connected channel profile was not found.' });
      const insights = await getInsights(req.params.channel_id);
      res.json({
        config: {
          channel_id: config.channel_id,
          niche: config.niche,
          seed_keywords: config.seed_keywords,
          competitor_channel_ids: config.competitor_channel_ids,
          manual_competitor_channel_ids: config.manual_competitor_channel_ids || [],
          competitor_sources: config.competitor_sources || [],
          auto_discover_competitors: config.auto_discover_competitors !== false,
          last_discovery_at: config.last_discovery_at || null,
          last_discovery_attempt_at: config.last_discovery_attempt_at || null,
          cooldown_days: config.cooldown_days,
          auto_apply_seo: config.auto_apply_seo !== false,
          auto_apply_metadata: config.auto_apply_metadata === true,
          minimum_outlier_views: config.minimum_outlier_views ?? 1000,
          last_metadata_change_at: config.last_metadata_change_at,
          last_successful_scan_date_ist: config.last_successful_scan_date_ist || '',
          last_scan_attempt_at: config.last_scan_attempt_at || null,
          analysis_status: config.analysis_status,
          seo_rules: config.seo_rules || []
        },
        cooldown: insights.cooldown
      });
    } catch (error) { next(error); }
  });

  router.post('/:channel_id/config', validChannel, async (req, res, next) => {
    try {
      const input = req.body;
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return res.status(400).json({ error: 'Competitor config must be an object.' });
      }
      const allowedKeys = [
        'niche', 'seed_keywords', 'competitor_channel_ids', 'cooldown_days',
        'auto_apply_seo', 'auto_apply_metadata', 'auto_discover_competitors', 'minimum_outlier_views'
      ];
      if (Object.keys(input).some((key) => !allowedKeys.includes(key))) {
        return res.status(400).json({ error: 'Unsupported competitor config field.' });
      }
      if (input.niche !== undefined && (typeof input.niche !== 'string' || input.niche.length > 200)) {
        return res.status(400).json({ error: 'niche must be a string of 200 characters or fewer.' });
      }
      if (input.seed_keywords !== undefined &&
          (!Array.isArray(input.seed_keywords) || input.seed_keywords.length > MAX_SEED_KEYWORDS ||
            input.seed_keywords.some((item) => typeof item !== 'string' || item.length > 100))) {
        return res.status(400).json({ error: `seed_keywords must contain at most ${MAX_SEED_KEYWORDS} strings.` });
      }
      if (input.competitor_channel_ids !== undefined &&
          (!Array.isArray(input.competitor_channel_ids) || input.competitor_channel_ids.length > MAX_COMPETITORS ||
            input.competitor_channel_ids.some((id) => typeof id !== 'string' ||
              (!COMPETITOR_CHANNEL_ID_PATTERN.test(id) && !/^@[A-Za-z0-9._-]{3,30}$/.test(id))))) {
        return res.status(400).json({ error: `competitor_channel_ids must contain at most ${MAX_COMPETITORS} YouTube channel IDs or @handles.` });
      }
      if (input.cooldown_days !== undefined &&
          (!Number.isInteger(input.cooldown_days) || input.cooldown_days < 14 || input.cooldown_days > 30)) {
        return res.status(400).json({ error: 'cooldown_days must be an integer from 14 to 30.' });
      }
      if (input.minimum_outlier_views !== undefined &&
          (!Number.isInteger(input.minimum_outlier_views) ||
            input.minimum_outlier_views < 0 || input.minimum_outlier_views > 1000000000)) {
        return res.status(400).json({ error: 'minimum_outlier_views must be an integer from 0 to 1000000000.' });
      }
      if (['auto_apply_seo', 'auto_apply_metadata', 'auto_discover_competitors'].some((key) =>
        input[key] !== undefined && typeof input[key] !== 'boolean'
      )) {
        return res.status(400).json({ error: 'Automation flags must be booleans.' });
      }
      if (!Object.keys(input).length) {
        return res.status(400).json({ error: 'At least one competitor config field is required.' });
      }
      if (!await ensureConfig(req.params.channel_id)) {
        return res.status(404).json({ error: 'Connected channel profile was not found.' });
      }
      const uniqueIds = input.competitor_channel_ids !== undefined
        ? await resolveIds(req.params.channel_id, [...new Set(input.competitor_channel_ids)])
        : undefined;
      if (uniqueIds?.includes(req.params.channel_id)) {
        return res.status(400).json({ error: 'A channel cannot be its own competitor.' });
      }
      const config = await updateConfig(req.params.channel_id, {
        ...input,
        ...(uniqueIds !== undefined ? { competitor_channel_ids: uniqueIds } : {})
      });
      res.json({ config });
    } catch (error) { next(error); }
  });

  router.post('/:channel_id/analyze', validChannel, async (req, res, next) => {
    try {
      const config = await ensureConfig(req.params.channel_id);
      if (!config) return res.status(404).json({ error: 'Connected channel profile was not found.' });
      if ((!config.competitor_channel_ids || config.competitor_channel_ids.length < 5) &&
          config.auto_discover_competitors === false) {
        return res.status(400).json({ error: 'Configure at least five competitor channels before analysis.' });
      }
      if (jobs.has(req.params.channel_id)) {
        return res.status(202).json({ status: 'running', message: 'A competitor analysis is already running.' });
      }
      void runAnalysis(req.params.channel_id, { autoDiscover: 'when-needed' }).catch((error) => {
        console.error(`Background competitor scan failed for ${req.params.channel_id}:`, error.message);
      });
      res.status(202).json({ status: 'running', channel_id: req.params.channel_id });
    } catch (error) { next(error); }
  });

  router.post('/:channel_id/discover', validChannel, async (req, res, next) => {
    try {
      const config = await ensureConfig(req.params.channel_id);
      if (!config) return res.status(404).json({ error: 'Connected channel profile was not found.' });
      if (jobs.has(req.params.channel_id)) {
        return res.status(409).json({ error: 'Competitor analysis is running; discovery will run with its scan.' });
      }
      const result = await runDiscovery(req.params.channel_id, { force: true });
      res.json({
        config: result.config,
        discovered: result.discovered,
        cached: result.cached
      });
    } catch (error) { next(error); }
  });

  router.get('/:channel_id/insights', validChannel, async (req, res, next) => {
    try {
      const insights = await getInsights(req.params.channel_id);
      if (!insights) return res.status(404).json({ error: 'Connected channel profile was not found.' });
      res.json(insights);
    } catch (error) { next(error); }
  });

  router.post('/:channel_id/apply-seo', validChannel, async (req, res, next) => {
    try {
      const result = await applySeo(req.params.channel_id, req.body || {});
      res.json(result);
    } catch (error) {
      const status = error?.status;
      const message = error instanceof Error ? error.message : 'Could not apply competitor SEO rules.';
      if (status === 423) return res.status(423).json({ error: message });
      if (status === 404) return res.status(404).json({ error: message });
      if (status === 400) return res.status(400).json({ error: message });
      if (message === 'Select at least one SEO or topic rule to apply.' ||
          message.startsWith('Only ') || message.includes('must contain at most ') || message.endsWith('must be a string.') ||
          message.endsWith('must be an array of strings.')) {
        return res.status(400).json({ error: message });
      }
      next(error);
    }
  });

  router.post('/cron-scan', async (req, res) => {
    const expected = process.env.CRON_SECRET;
    if (!expected) return res.status(503).json({ error: 'CRON_SECRET is not configured.' });
    if (!secretsMatch(req.get('x-cron-secret'), expected)) {
      return res.status(401).json({ error: 'Competitor cron scan is not authorized.' });
    }
    const requestTime = currentTime();
    const { date: todayIst, hour: hourIst } = getIstScanTime(requestTime);
    if (hourIst < 2 && req.query.force !== 'true') {
      try {
        const channels = await connectedChannels();
        return res.json({ skipped: channels.length, completed: 0, failed: 0 });
      } catch (error) {
        console.error('Competitor cron scan could not enumerate channels:', error.message);
        return res.status(500).json({ skipped: 0, completed: 0, failed: 1 });
      }
    }

    void (async () => {
      const summary = { skipped: 0, completed: 0, failed: 0 };
      let channels;
      try {
        channels = await connectedChannels();
      } catch (error) {
        console.error('Competitor cron scan could not enumerate channels:', error.message);
        summary.failed += 1;
        onCronComplete(summary);
        return;
      }
      for (const channel of channels) {
        try {
          const config = await ensureConfig(channel.channelId);
          if (!config) {
            summary.skipped += 1;
            continue;
          }
          if (config.last_successful_scan_date_ist === todayIst) {
            summary.skipped += 1;
            continue;
          }
          if (config.auto_discover_competitors === false &&
              (!Array.isArray(config.competitor_channel_ids) || config.competitor_channel_ids.length < 5)) {
            summary.skipped += 1;
            continue;
          }
          const attemptedAt = currentTime();
          const lastAttempt = config.last_scan_attempt_at
            ? new Date(config.last_scan_attempt_at).getTime()
            : Number.NaN;
          if (jobs.has(channel.channelId) ||
              (config.analysis_status === 'running' &&
                Number.isFinite(lastAttempt) &&
                lastAttempt > attemptedAt.getTime() - CRON_RETRY_LOCK_MS)) {
            summary.skipped += 1;
            continue;
          }
          if (!await claimScan(channel.channelId, todayIst, attemptedAt)) {
            summary.skipped += 1;
            continue;
          }
          if (jobs.has(channel.channelId)) {
            summary.skipped += 1;
            continue;
          }
          await runAnalysis(channel.channelId, {
            autoApply: true,
            autoDiscover: config.auto_discover_competitors === false ? false : 'always',
            successfulScanDateIst: todayIst
          });
          summary.completed += 1;
        } catch (error) {
          summary.failed += 1;
          console.error(`Nightly competitor scan failed for ${channel.channelId}:`, error.message);
        }
      }
      onCronComplete(summary);
      console.info(`Competitor cron scan summary: ${JSON.stringify(summary)}`);
    })().catch((error) => {
      console.error('Nightly competitor scan failed unexpectedly:', error.message);
      onCronComplete({ skipped: 0, completed: 0, failed: 1 });
    });
    res.status(202).json({ skipped: 0, completed: 0, failed: 0 });
  });

  return router;
}

export { createCompetitorRouter };
export default createCompetitorRouter();
