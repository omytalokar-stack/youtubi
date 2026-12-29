import { createHmac, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import CompetitorInsight from '../models/CompetitorInsight.js';
import {
  COMPETITOR_CHANNEL_ID_PATTERN, MAX_COMPETITORS, MAX_SEED_KEYWORDS,
  analyzeCompetitorChannel, applyAutomatedCompetitorRecommendations, applyCompetitorSeo, ensureCompetitorConfig,
  getCompetitorInsights, resolveCompetitorChannelIds, updateCompetitorConfig, verifyConnectedChannel
} from '../services/competitor_engine.js';
import { listConnectedChannels } from '../services/youtubeService.js';

const jobs = new Map();

function secretsMatch(supplied, expected) {
  if (typeof supplied !== 'string' || !expected) return false;
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function createCompetitorRouter(dependencies = {}) {
  const router = Router();
  const connected = dependencies.verifyConnectedChannel || verifyConnectedChannel;
  const ensureConfig = dependencies.ensureCompetitorConfig || ensureCompetitorConfig;
  const updateConfig = dependencies.updateCompetitorConfig || updateCompetitorConfig;
  const getInsights = dependencies.getCompetitorInsights || getCompetitorInsights;
  const analyze = dependencies.analyzeCompetitorChannel || analyzeCompetitorChannel;
  const applySeo = dependencies.applyCompetitorSeo || applyCompetitorSeo;
  const applyAutomatedRecommendations = dependencies.applyAutomatedCompetitorRecommendations ||
    applyAutomatedCompetitorRecommendations;
  const resolveIds = dependencies.resolveCompetitorChannelIds || resolveCompetitorChannelIds;
  const connectedChannels = dependencies.listConnectedChannels || listConnectedChannels;
  const setAnalysisStatus = dependencies.setAnalysisStatus || ((channelId, update) => CompetitorInsight.updateOne(
    { channel_id: channelId, record_type: 'config' },
    { $set: update }
  ));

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

  async function runAnalysis(channelId, { autoApply = false } = {}) {
    if (jobs.has(channelId)) return jobs.get(channelId);
    const job = (async () => {
      try {
        await setAnalysisStatus(channelId, {
          analysis_status: 'running', analysis_started_at: new Date(), analysis_error: ''
        });
        const report = await analyze(channelId);
        if (autoApply) await applyAutomatedRecommendations(channelId, report);
        await setAnalysisStatus(channelId, { analysis_status: 'completed', analysis_error: '' });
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
          cooldown_days: config.cooldown_days,
          auto_apply_seo: config.auto_apply_seo !== false,
          auto_apply_metadata: config.auto_apply_metadata === true,
          last_metadata_change_at: config.last_metadata_change_at,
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
        'auto_apply_seo', 'auto_apply_metadata'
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
      if (['auto_apply_seo', 'auto_apply_metadata'].some((key) =>
        input[key] !== undefined && typeof input[key] !== 'boolean'
      )) {
        return res.status(400).json({ error: 'auto_apply_seo and auto_apply_metadata must be booleans.' });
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
      if (!config.competitor_channel_ids || config.competitor_channel_ids.length < 5) {
        return res.status(400).json({ error: 'Configure at least five competitor channels before analysis.' });
      }
      if (jobs.has(req.params.channel_id)) {
        return res.status(202).json({ status: 'running', message: 'A competitor analysis is already running.' });
      }
      await setAnalysisStatus(req.params.channel_id, { analysis_status: 'queued', analysis_error: '' });
      void runAnalysis(req.params.channel_id).catch((error) => {
        console.error(`Background competitor scan failed for ${req.params.channel_id}:`, error.message);
      });
      res.status(202).json({ status: 'queued', channel_id: req.params.channel_id });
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
    void (async () => {
      const channels = await connectedChannels();
      for (const channel of channels) {
        try {
          const config = await ensureConfig(channel.channelId);
          if (!config || config.competitor_channel_ids.length < 5 || jobs.has(channel.channelId)) continue;
          await runAnalysis(channel.channelId, { autoApply: true });
        } catch (error) {
          console.error(`Nightly competitor scan failed for ${channel.channelId}:`, error.message);
        }
      }
    })().catch((error) => console.error('Nightly competitor scan could not enumerate channels:', error.message));
    res.status(202).json({ status: 'accepted', message: 'Nightly competitor scan is running sequentially.' });
  });

  return router;
}

export { createCompetitorRouter };
export default createCompetitorRouter();
