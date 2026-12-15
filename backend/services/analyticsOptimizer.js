import ChannelProfile from '../models/ChannelProfile.js';
import BrainMemory from '../models/BrainMemory.js';
import VideoLog from '../models/VideoLog.js';
import { fetchChannelDiscoveryInsights, fetchRecentVideoAnalytics } from './youtubeService.js';
import { createGeminiClient, GEMINI_TEXT_MODELS, withGeminiModels } from './geminiApiKeys.js';

function median(values) {
  const sorted = values.slice().sort((left, right) => left - right);
  if (!sorted.length) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const EXPERIMENT_VARIABLES = ['hookStyle', 'titlePattern', 'topicBucket', 'pacingLoop'];

function number(video, key) {
  return Number.isFinite(Number(video?.[key])) ? Number(video[key]) : 0;
}

function formatVideos(videos, format) {
  return videos.filter((video) => (video.format || 'shorts') === format);
}

function defaultFormatState() {
  return {
    experimentLevel: 0,
    audienceProfile: {},
    lockedWinningFormula: {},
    activeExperiment: null,
    blacklistedExperiments: [],
    plateauState: { consecutiveStalls: 0, holdUntil: null, lastEvaluatedVideoId: '' }
  };
}

function medianMetric(videos, key) {
  return median(videos.map((video) => number(video, key)).filter((value) => value > 0));
}

function experimentBlacklistContains(state, variableChanged, hypothesis) {
  const normalizedHypothesis = String(hypothesis || '').trim().toLowerCase();
  return (state.blacklistedExperiments || []).some((item) =>
    item.variableChanged === variableChanged &&
    String(item.hypothesis || '').trim().toLowerCase() === normalizedHypothesis
  );
}

export function diagnoseExperiment(insights = {}, state = defaultFormatState()) {
  const signals = insights.signals || {};
  const viewers = insights.viewerTypes || {};
  const viewerMixAvailable = insights.viewerMixAvailable !== false &&
    (viewers.regularShare !== undefined || viewers.casualShare !== undefined);
  const searchTerms = (insights.searchTerms || []).slice(0, 3);
  let recommendation;
  if (signals.weakYouTubeSearch) {
    if (!searchTerms.length) {
      return { hold: true, diagnosisTrigger: 'YouTube Search discovery is weak, but usable viewer search terms are unavailable; do not guess keywords.' };
    }
    recommendation = {
      variableChanged: 'titlePattern',
      hypothesis: `Align the title pattern with real YouTube Search terms (${searchTerms.join(', ')}) while preserving locked metadata.`,
      contentBucket: searchTerms.join(', '),
      diagnosisTrigger: 'YouTube Search discovery is weak; real viewer search terms indicate a packaging mismatch.'
    };
  } else if (viewerMixAvailable && (viewers.regularShare < 0.15 || viewers.casualShare < 0.2)) {
    recommendation = {
      variableChanged: 'pacingLoop',
      hypothesis: 'Turn a proven niche topic into a repeatable, clearly branded multi-part series.',
      contentBucket: (state.audienceProfile?.externalAudienceThemes || [])[0] || 'proven niche topic',
      diagnosisTrigger: 'Casual or regular viewers are weak; improve repeat viewing with a consistent series loop.'
    };
  } else if (
    signals.lowChoseToView || signals.lowImpressionWatchTime ||
    signals.stalledNewViewers || signals.stalledUniqueViewers ||
    (viewerMixAvailable && viewers.newShare > 0.7 && viewers.regularShare < 0.1)
  ) {
    const variableChanged = signals.lowChoseToView ? 'hookStyle' : 'topicBucket';
    recommendation = {
      variableChanged,
      hypothesis: variableChanged === 'hookStyle'
        ? 'Test a niche-accurate two-second opening without changing topic, tone, or schedule.'
        : 'Broaden a proven niche topic using an external-audience or seasonal theme without trend-chasing.',
      contentBucket: (state.audienceProfile?.externalAudienceThemes || [])[0] || 'niche-aligned broad-appeal topic',
      diagnosisTrigger: 'New/unique viewer reach or feed/impression conversion has stalled; test one discovery variable.'
    };
  } else if (viewerMixAvailable &&
    viewers.newShare > 0 && viewers.casualShare > 0 && viewers.regularShare > 0
  ) {
    return { hold: true, diagnosisTrigger: 'New, casual, and regular viewers are balanced; hold the locked formula steady.' };
  } else {
    recommendation = {
      variableChanged: 'topicBucket',
      hypothesis: 'Test one adjacent, audience-aligned topic bucket while holding the channel signature steady.',
      contentBucket: (state.audienceProfile?.externalAudienceThemes || [])[0] || 'adjacent niche topic',
      diagnosisTrigger: 'Baseline established; test one niche-aligned discovery topic.'
    };
  }

  if (experimentBlacklistContains(state, recommendation.variableChanged, recommendation.hypothesis)) {
    const alternatives = EXPERIMENT_VARIABLES.filter((variable) =>
      variable !== recommendation.variableChanged &&
      !(state.blacklistedExperiments || []).some((item) => item.variableChanged === variable)
    );
    if (!alternatives.length) {
      return { hold: true, diagnosisTrigger: 'All eligible experiment variables are blacklisted; keep the proven formula.' };
    }
    recommendation = {
      ...recommendation,
      variableChanged: alternatives[0],
      hypothesis: `Test a different ${alternatives[0]} while excluding permanently blacklisted tactics.`,
      diagnosisTrigger: `${recommendation.diagnosisTrigger} The previously proposed tactic is blacklisted.`
    };
  }
  return recommendation;
}

function createActiveExperiment(format, state, baselineVideos, diagnosis, now) {
  const variableChanged = EXPERIMENT_VARIABLES.includes(diagnosis.variableChanged)
    ? diagnosis.variableChanged
    : 'topicBucket';
  return {
    id: `${format}-level-${state.experimentLevel + 1}-${now.getTime()}`,
    format,
    contentBucket: diagnosis.contentBucket || '',
    levelTarget: state.experimentLevel + 1,
    hypothesis: diagnosis.hypothesis,
    variableChanged,
    diagnosisTrigger: diagnosis.diagnosisTrigger,
    startedAt: now,
    evaluationWindowDays: 4,
    minVideosToEvaluate: 3,
    evaluationStatus: 'Collecting evaluation-window uploads.',
    baselinePeakViews: Math.max(0, ...baselineVideos.map((video) => number(video, 'views'))),
    baselineRollingMedianViews: medianMetric(baselineVideos, 'views'),
    baselineUniqueViewers: medianMetric(baselineVideos, 'uniqueViewers'),
    baselineAvdSeconds: medianMetric(baselineVideos, 'averageViewDuration'),
    baselineApvPct: medianMetric(baselineVideos, 'retention'),
    baselineChoseToViewOrCtrPct: median(
      baselineVideos.map((video) => number(video, 'choseToViewPct') || number(video, 'ctr')).filter((value) => value > 0)
    ),
    baselineSubscriberGain: medianMetric(baselineVideos, 'subscriberGain'),
    baselineLikeRate: median(baselineVideos
      .filter((video) => number(video, 'views') > 0)
      .map((video) => number(video, 'likes') / number(video, 'views'))),
    videosTested: []
  };
}

function testedVideo(video) {
  return {
    videoId: video.videoId,
    testedAt: video.publishedAt ? new Date(video.publishedAt) : null,
    views: number(video, 'views'),
    uniqueViewers: number(video, 'uniqueViewers'),
    averageViewDuration: number(video, 'averageViewDuration'),
    averagePercentageViewed: number(video, 'retention'),
    choseToViewPct: number(video, 'choseToViewPct'),
    ctr: number(video, 'ctr'),
    likes: number(video, 'likes'),
    subscriberGain: number(video, 'subscriberGain'),
    targetAudienceRetention: number(video, 'targetAudienceRetention')
  };
}

function evaluateActiveExperiment(state, videos, insights, now) {
  const experiment = state.activeExperiment;
  const testedIds = new Set((experiment.videosTested || []).map((video) => video.videoId));
  const startedAt = new Date(experiment.startedAt || now);
  const windowEnd = new Date(startedAt.getTime() + Number(experiment.evaluationWindowDays || 4) * 86400000);
  const added = videos
    .filter((video) => video.videoId && !testedIds.has(video.videoId) &&
      new Date(video.publishedAt || 0) >= startedAt &&
      new Date(video.publishedAt || 0) <= windowEnd)
    .map(testedVideo);
  experiment.videosTested = [...(experiment.videosTested || []), ...added].slice(-20);

  const newest = added[added.length - 1];
  if (experiment.variableChanged === 'titlePattern' && newest) {
    const baselineCtr = experiment.baselineChoseToViewOrCtrPct;
    const currentCtr = newest.choseToViewPct || newest.ctr;
    if (baselineCtr > 0 && currentCtr > 0 && currentCtr < baselineCtr * 0.85) {
      return { outcome: 'rollback', reason: 'CTR or chose-to-view fell sharply after a metadata experiment.' };
    }
  }

  const windowElapsed = now.getTime() - startedAt.getTime() >=
    Number(experiment.evaluationWindowDays || 4) * 86400000;
  if (!windowElapsed || experiment.videosTested.length < Number(experiment.minVideosToEvaluate || 3)) {
    experiment.evaluationStatus = 'Collecting evaluation-window uploads.';
    return { outcome: 'active' };
  }

  const samples = experiment.videosTested;
  const views = medianMetric(samples, 'views');
  const peakViews = Math.max(0, ...samples.map((video) => video.views));
  const uniqueViewers = medianMetric(samples, 'uniqueViewers');
  const avd = medianMetric(samples, 'averageViewDuration');
  const apv = medianMetric(samples, 'averagePercentageViewed');
  const likeRate = median(samples.filter((video) => video.views > 0).map((video) => video.likes / video.views));
  const subscribers = medianMetric(samples, 'subscriberGain');
  const targetAligned = Boolean(insights.targetAudienceRetentionRising && insights.targetSubscriberConversionRising);
  const watchMetricsAvailable = experiment.baselineAvdSeconds > 0 && avd > 0 &&
    experiment.baselineApvPct > 0 && apv > 0;
  const watchHealthy = watchMetricsAvailable &&
    avd >= experiment.baselineAvdSeconds * 0.9 &&
    apv >= experiment.baselineApvPct * 0.9;
  const engagementHealthy = experiment.baselineLikeRate > 0 && likeRate > 0 &&
    likeRate >= experiment.baselineLikeRate * 0.9;
  const subscriberGrowth = targetAligned || (subscribers > 0 &&
    (!experiment.baselineSubscriberGain || subscribers >= experiment.baselineSubscriberGain));

  if (
    experiment.baselineRollingMedianViews > 0 && views > experiment.baselineRollingMedianViews &&
    peakViews > experiment.baselinePeakViews &&
    experiment.baselineUniqueViewers > 0 && uniqueViewers > experiment.baselineUniqueViewers &&
    watchMetricsAvailable && (watchHealthy || targetAligned) && engagementHealthy && subscriberGrowth
  ) {
    return { outcome: 'promote', views, uniqueViewers, targetAligned };
  }

  const viewsDown = experiment.baselineRollingMedianViews > 0 && views < experiment.baselineRollingMedianViews * 0.9;
  const uniqueDown = experiment.baselineUniqueViewers > 0 && uniqueViewers < experiment.baselineUniqueViewers * 0.9;
  if (viewsDown && uniqueDown && !targetAligned) {
    return { outcome: 'rollback', reason: 'Format-matched rolling median views and unique viewers both fell below baseline.' };
  }
  const missingMetrics = [];
  if (!experiment.baselineUniqueViewers || !uniqueViewers) missingMetrics.push('unique-viewer');
  if (!watchMetricsAvailable) missingMetrics.push('average-view-duration/percentage-viewed');
  if (!engagementHealthy) missingMetrics.push('like-engagement');
  if (!subscriberGrowth) missingMetrics.push('subscriber-growth');
  return {
    outcome: 'inconclusive',
    reason: missingMetrics.length
      ? `Waiting for required ${missingMetrics.join(', ')} metrics; no promotion or rollback without them.`
      : 'Results are mixed; continue holding the current experiment level.'
  };
}

function diagnosticContext(insights, history) {
  const priorVideos = history.slice(0, -1).slice(-10);
  const latest = history[history.length - 1];
  const previousUnique = medianMetric(priorVideos, 'uniqueViewers');
  const previousChoiceRate = median(priorVideos
    .map((video) => number(video, 'choseToViewPct') || number(video, 'ctr'))
    .filter((value) => value > 0));
  const currentChoiceRate = latest
    ? number(latest, 'choseToViewPct') || number(latest, 'ctr')
    : 0;
  const viewerTypes = insights.viewerTypes || {};
  return {
    ...insights,
    signals: {
      ...(insights.signals || {}),
      stalledUniqueViewers: previousUnique > 0 && latest &&
        number(latest, 'uniqueViewers') < previousUnique * 0.9,
      stalledNewViewers: viewerTypes.newShare > 0 && viewerTypes.newShare < 0.1,
      lowChoseToView: previousChoiceRate > 0 && currentChoiceRate > 0 &&
        currentChoiceRate < previousChoiceRate * 0.85
    }
  };
}

export function updateFormatExperiment(format, inputState, videos, insights = {}, now = new Date()) {
  const state = {
    ...defaultFormatState(),
    ...inputState,
    audienceProfile: { ...defaultFormatState().audienceProfile, ...(inputState?.audienceProfile || {}) },
    lockedWinningFormula: { ...defaultFormatState().lockedWinningFormula, ...(inputState?.lockedWinningFormula || {}) },
    blacklistedExperiments: [...(inputState?.blacklistedExperiments || [])],
    plateauState: { ...defaultFormatState().plateauState, ...(inputState?.plateauState || {}) }
  };
  const formatHistory = formatVideos(videos, format)
    .sort((left, right) => new Date(left.publishedAt || 0) - new Date(right.publishedAt || 0));
  let outcome = 'steady';
  let newMistakeRule = '';
  let newWinningTactic = '';

  if (state.activeExperiment) {
    const result = evaluateActiveExperiment(state, formatHistory, insights, now);
    outcome = result.outcome;
    if (result.outcome === 'promote') {
      const experiment = state.activeExperiment;
      state.experimentLevel = experiment.levelTarget;
      state.lockedWinningFormula = {
        ...state.lockedWinningFormula,
        hookStyle: experiment.variableChanged === 'hookStyle' ? experiment.hypothesis : state.lockedWinningFormula.hookStyle,
        themeBucket: experiment.variableChanged === 'topicBucket' ? experiment.contentBucket : state.lockedWinningFormula.themeBucket,
        pacing: experiment.variableChanged === 'pacingLoop' ? experiment.hypothesis : state.lockedWinningFormula.pacing,
        metadataStructure: experiment.variableChanged === 'titlePattern' ? experiment.hypothesis : state.lockedWinningFormula.metadataStructure,
        seriesPattern: experiment.variableChanged === 'pacingLoop'
          ? experiment.hypothesis
          : (state.lockedWinningFormula.seriesPattern || experiment.hypothesis),
        levelUnlocked: state.experimentLevel
      };
      state.activeExperiment = null;
      state.plateauState = {
        ...state.plateauState,
        consecutiveStalls: 0,
        lastStableAt: now,
        holdUntil: new Date(now.getTime() + 4 * 86400000),
        lastEvaluatedVideoId: ''
      };
      newWinningTactic = `Level ${state.experimentLevel} breakthrough: repeat ${experiment.hypothesis}`;
    } else if (result.outcome === 'rollback') {
      const failed = state.activeExperiment;
      state.blacklistedExperiments.push({
        hypothesis: failed.hypothesis,
        variableChanged: failed.variableChanged,
        antiPattern: `${failed.variableChanged}: ${failed.contentBucket}`,
        reason: result.reason,
        blacklistedAt: now
      });
      state.activeExperiment = null;
      state.plateauState = {
        ...state.plateauState,
        consecutiveStalls: 0,
        holdUntil: new Date(now.getTime() + 3 * 86400000),
        lastEvaluatedVideoId: ''
      };
      newMistakeRule = `Do not repeat blacklisted ${failed.variableChanged} experiment: ${failed.hypothesis}. ${result.reason}`;
    } else if (result.outcome === 'inconclusive') {
      state.activeExperiment.evaluationStatus = result.reason;
    }
    return { state, outcome, newMistakeRule, newWinningTactic };
  }

  if (!formatHistory.length) return { state, outcome, newMistakeRule, newWinningTactic };
  const latest = formatHistory[formatHistory.length - 1];
  const holdUntil = state.plateauState.holdUntil ? new Date(state.plateauState.holdUntil) : null;
  if (holdUntil && (now < holdUntil || new Date(latest.publishedAt || 0) < holdUntil)) {
    return { state, outcome: 'holding', newMistakeRule, newWinningTactic };
  }
  if (!state.lockedWinningFormula.levelUnlocked && state.experimentLevel === 0 && formatHistory.length >= 3) {
    const diagnosis = diagnoseExperiment(diagnosticContext(insights, formatHistory), state);
    if (!diagnosis.hold) {
      state.activeExperiment = createActiveExperiment(format, state, formatHistory.slice(-10), diagnosis, now);
      outcome = 'started';
      return { state, outcome, newMistakeRule, newWinningTactic };
    }
  }

  if (latest.videoId && latest.videoId !== state.plateauState.lastEvaluatedVideoId) {
    const baselineVideos = formatHistory.slice(0, -1).slice(-10);
    const baselineViews = medianMetric(baselineVideos, 'views');
    const stalled = baselineViews > 0 && number(latest, 'views') < baselineViews * 0.9;
    state.plateauState.lastEvaluatedVideoId = latest.videoId;
    state.plateauState.consecutiveStalls = stalled ? state.plateauState.consecutiveStalls + 1 : 0;
    if (stalled && state.plateauState.consecutiveStalls === 3) state.plateauState.plateauDetectedAt = now;
  }
  if (state.plateauState.consecutiveStalls >= 3 && state.lockedWinningFormula.levelUnlocked > 0) {
    const diagnosis = diagnoseExperiment(diagnosticContext(insights, formatHistory), state);
    if (!diagnosis.hold) {
      state.activeExperiment = createActiveExperiment(format, state, formatHistory.slice(-10), diagnosis, now);
      outcome = 'started';
    }
  }
  return { state, outcome, newMistakeRule, newWinningTactic };
}

function metricsForScore(video) {
  const ageDays = Math.max(1, (Date.now() - new Date(video.publishedAt || Date.now()).getTime()) / 86400000);
  return {
    viewVelocity: Number(video.views || 0) / ageDays,
    impressionVelocity: Number(video.impressions || 0) / ageDays,
    ctr: Number(video.ctr || 0),
    retention: Number(video.retention || 0),
    averageViewDuration: Number(video.averageViewDuration || 0),
    likeRate: Number(video.views) > 0 ? Number(video.likes || 0) / Number(video.views) : 0
  };
}

export function classifyPerformance(videos) {
  if (!videos.length) return [];
  return ['shorts', 'longForm'].flatMap((format) => {
    const group = videos.filter((video) => (video.format || 'shorts') === format);
    if (!group.length) return [];
    const metrics = group.map(metricsForScore);
    const baselines = Object.keys(metrics[0]).reduce((result, key) => {
      result[key] = median(metrics.map((item) => item[key]).filter((value) => value > 0));
      return result;
    }, {});
    const scored = group.map((video, index) => {
      const components = Object.entries(metrics[index])
        .filter(([key, value]) => value > 0 && baselines[key] > 0)
        .map(([key, value]) => Math.min(value / baselines[key], 3));
      return { ...video, performanceScore: components.length ? components.reduce((sum, value) => sum + value, 0) / components.length : 0 };
    });
    const scoreMedian = median(scored.map((video) => video.performanceScore));
    return scored.map((video) => ({
      ...video,
      classification: video.performanceScore > 0 && video.performanceScore >= scoreMedian ? 'winner' : 'underperformer'
    }));
  });
}

function parseJson(text) {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JSON.parse(cleaned);
}

function scorecardEntry(video) {
  return {
    videoId: video.videoId,
    title: video.title,
    classification: video.classification,
    score: video.performanceScore,
    views: video.views,
    format: video.format || 'shorts',
    impressions: video.impressions,
    ctr: video.ctr,
    averageViewDuration: video.averageViewDuration,
    retention: video.retention,
    uniqueViewers: video.uniqueViewers || 0,
    subscriberGain: video.subscriberGain || 0,
    likes: video.likes,
    publishedAt: video.publishedAt ? new Date(video.publishedAt) : null
  };
}

export function createOfflinePerformancePatterns(classifiedVideos) {
  const winners = classifiedVideos.filter((video) => video.classification === 'winner');
  const underperformers = classifiedVideos.filter((video) => video.classification === 'underperformer');
  return {
    winningFormula: winners.length
      ? 'Relative high performers are recorded; no causal formula is inferred offline.'
      : 'Insufficient evidence to infer a winning formula from this scorecard.',
    winningTactic: winners.length
      ? 'Use the recorded relative winners as examples, without assuming the pattern caused their results.'
      : 'Keep the opening concrete and align each visual with its spoken beat.',
    mistakeRule: underperformers.length
      ? 'Review underperformers against the scorecard; the offline fallback does not infer a cause.'
      : 'Insufficient evidence to define a mistake rule.',
    nextVideoStrategy: 'Open with a concrete action, reveal one useful detail per beat, and keep packaging accurate.'
  };
}

export async function fetchRecentAnalyticsOrFallback(channelId, fetcher = fetchRecentVideoAnalytics) {
  try {
    return await fetcher(channelId, 30);
  } catch (error) {
    console.warn(`Recent YouTube analytics unavailable for ${channelId}; continuing with saved channel DNA: ${error.message}`);
    return [];
  }
}

async function fetchDiscoveryInsightsOrFallback(channelId) {
  try {
    return await fetchChannelDiscoveryInsights(channelId);
  } catch (error) {
    console.warn(`YouTube audience insights unavailable for ${channelId}; preserving saved audience profile: ${error.message}`);
    return {};
  }
}

async function extractPatterns(channelId, classifiedVideos) {
  const winners = classifiedVideos.filter((video) => video.classification === 'winner');
  const underperformers = classifiedVideos.filter((video) => video.classification === 'underperformer');
  try {
    const text = await withGeminiModels(GEMINI_TEXT_MODELS, async (apiKey, model) => {
      const ai = createGeminiClient(apiKey);
      const response = await ai.models.generateContent({
        model,
        contents: `You are analyzing performance for YouTube channel ${channelId}. Use only these records and do not claim causation that the sample cannot support. Winners are ranked relative to this channel's recent videos using views/impressions velocity, CTR, average view duration, retention, and likes per view. Return JSON exactly with string fields winningFormula, winningTactic, mistakeRule, and nextVideoStrategy. The formula should describe supported hook, pacing, topic, title, or tag patterns in winners. The mistake rule should describe a supported contrast in underperformers; if there is no supported pattern, explicitly say evidence is insufficient. The next strategy must be a practical next-Short recommendation focused on the opening 3 seconds, completion/rewatch, and accurate CTR packaging, without promising results.\nWinners: ${JSON.stringify(winners.slice(0, 12))}\nUnderperformers: ${JSON.stringify(underperformers.slice(0, 12))}`,
        config: { responseMimeType: 'application/json', temperature: 0.2 }
      });
      return response.text || '';
    });
    const result = parseJson(text);
    for (const field of ['winningFormula', 'winningTactic', 'mistakeRule', 'nextVideoStrategy']) {
      if (typeof result[field] !== 'string' || !result[field].trim()) {
        throw new Error(`Gemini returned an incomplete channel performance analysis (${field}).`);
      }
    }
    return result;
  } catch (error) {
    console.warn(`Gemini performance analysis unavailable for ${channelId}; using offline scorecard guidance: ${error.message}`);
    return createOfflinePerformancePatterns(classifiedVideos);
  }
}

export async function learnChannelPerformance(channelId) {
  const [profile, loggedVideos] = await Promise.all([
    ChannelProfile.findOne({ channelId }).lean(),
    VideoLog.find({ channelId }).sort({ publishedAt: -1 }).limit(50)
      .select('videoId format hook script title tags views impressions ctr averageViewDuration retention uniqueViewers choseToViewPct subscriberGain likes publishedAt').lean()
  ]);
  if (!profile) throw new Error(`Channel profile not found for ${channelId}.`);
  const [recentVideos, insights] = await Promise.all([
    fetchRecentAnalyticsOrFallback(channelId),
    fetchDiscoveryInsightsOrFallback(channelId)
  ]);
  if (!recentVideos.length) return { channelId, scorecard: [], learned: false };

  const logsById = new Map(loggedVideos.map((video) => [video.videoId, video]));
  const classifiedVideos = classifyPerformance(recentVideos.map((video) => ({
    ...video,
    format: logsById.get(video.videoId)?.format || video.format || 'shorts',
    uniqueViewers: video.uniqueViewers || logsById.get(video.videoId)?.uniqueViewers || 0,
    choseToViewPct: video.choseToViewPct || logsById.get(video.videoId)?.choseToViewPct || 0,
    subscriberGain: video.subscriberGain || logsById.get(video.videoId)?.subscriberGain || 0,
    hook: logsById.get(video.videoId)?.hook || '',
    script: logsById.get(video.videoId)?.script || '',
    tags: video.tags?.length ? video.tags : (logsById.get(video.videoId)?.tags || []),
    title: video.title || logsById.get(video.videoId)?.title || ''
  })));
  await Promise.all(classifiedVideos.map((video) => {
    const set = {
      views: video.views,
      impressions: video.impressions,
      ctr: video.ctr,
      averageViewDuration: video.averageViewDuration,
      retention: video.retention,
      likes: video.likes
    };
    for (const key of ['uniqueViewers', 'choseToViewPct', 'subscriberGain']) {
      if (number(video, key) > 0) set[key] = number(video, key);
    }
    return VideoLog.updateOne(
      { channelId, videoId: video.videoId },
      { $set: set }
    );
  }));

  const patterns = await extractPatterns(channelId, classifiedVideos);
  const existingMemory = await BrainMemory.findOne({ channelId }).lean() || {};
  const formatStates = {};
  const stateChanges = [];
  for (const format of ['shorts', 'longForm']) {
    const formatVideos = classifiedVideos.filter((video) => video.format === format);
    const formatInsights = {
      ...insights,
      viewerTypes: insights.viewerTypes || {},
      signals: insights.signals || {}
    };
    const result = updateFormatExperiment(
      format,
      existingMemory.formatStates?.[format] || defaultFormatState(),
      formatVideos,
      formatInsights
    );
    if (insights.demographics?.length || insights.regions?.length ||
      Object.values(insights.viewerTypes || {}).some((share) => share > 0)) {
      const topDemographic = [...(insights.demographics || [])]
        .sort((left, right) => right.viewerPercentage - left.viewerPercentage)[0];
      result.state.audienceProfile = {
        ...result.state.audienceProfile,
        ageGroup: topDemographic?.ageGroup || result.state.audienceProfile.ageGroup || '',
        primaryRegion: insights.regions?.[0]?.country || result.state.audienceProfile.primaryRegion || '',
        viewerMix: Object.values(insights.viewerTypes || {}).some((share) => share > 0)
          ? insights.viewerTypes
          : result.state.audienceProfile.viewerMix || {},
        genderSplit: Object.fromEntries((insights.demographics || []).reduce((totals, item) => {
          totals.set(item.gender, (totals.get(item.gender) || 0) + item.viewerPercentage);
          return totals;
        }, new Map())),
        primaryLanguage: result.state.audienceProfile.primaryLanguage || ''
      };
    }
    if (insights.searchTerms?.length) {
      result.state.lockedWinningFormula.topSearchTerms = insights.searchTerms.slice(0, 10);
    }
    formatStates[format] = result.state;
    stateChanges.push(result);
  }
  const newMistakeRules = stateChanges.map((change) => change.newMistakeRule).filter(Boolean);
  const newWinningTactics = stateChanges.map((change) => change.newWinningTactic).filter(Boolean);
  const mistakeRules = [...new Set([...(existingMemory.mistakeRules || []), patterns.mistakeRule, ...newMistakeRules])].slice(-50);
  const winningTactics = [...new Set([...(existingMemory.winningTactics || []), patterns.winningTactic, ...newWinningTactics])].slice(-50);
  const memory = await BrainMemory.findOneAndUpdate({ channelId }, {
    $set: {
      winningTactics,
      mistakeRules,
      winningBlueprint: patterns.winningFormula,
      nextVideoStrategy: patterns.nextVideoStrategy,
      performanceScorecard: classifiedVideos.map(scorecardEntry),
      formatStates,
      lastAutoAuditAt: new Date()
    },
    $setOnInsert: { channelId }
  }, { upsert: true, new: true, runValidators: true });

  return {
    channelId,
    scorecard: memory.performanceScorecard,
    formatStates: memory.formatStates,
    winningFormula: patterns.winningFormula,
    winningTactic: patterns.winningTactic,
    mistakeRule: patterns.mistakeRule,
    nextVideoStrategy: patterns.nextVideoStrategy,
    lastAutoAuditAt: memory.lastAutoAuditAt,
    learned: true
  };
}

export async function auditChannel(channelId) {
  const analysis = await learnChannelPerformance(channelId);
  if (!analysis.learned) throw new Error('This channel has no recent videos to audit.');
  return analysis;
}
