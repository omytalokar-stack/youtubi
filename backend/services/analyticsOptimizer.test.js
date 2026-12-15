import assert from 'node:assert/strict';
import test from 'node:test';
import BrainMemory from '../models/BrainMemory.js';
import {
  classifyPerformance, createOfflinePerformancePatterns, diagnoseExperiment,
  fetchRecentAnalyticsOrFallback, updateFormatExperiment
} from './analyticsOptimizer.js';

test('keeps script generation unblocked when YouTube analytics quota is unavailable', async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(message);
  try {
    const videos = await fetchRecentAnalyticsOrFallback('channel-id', async () => {
      throw new Error('YouTube Search Queries quota exceeded.');
    });
    assert.deepEqual(videos, []);
    assert.match(warnings[0], /continuing with saved channel DNA/);
    assert.match(warnings[0], /quota exceeded/i);
  } finally {
    console.warn = originalWarn;
  }
});

test('produces cautious offline channel guidance without Gemini', () => {
  const patterns = createOfflinePerformancePatterns([
    { classification: 'winner' },
    { classification: 'underperformer' }
  ]);
  assert.match(patterns.winningFormula, /no causal formula is inferred/);
  assert.match(patterns.mistakeRule, /does not infer a cause/);
  assert.ok(patterns.nextVideoStrategy);
});

test('classifies recent videos relative to channel views, CTR, retention, and likes', () => {
  const classified = classifyPerformance([
    { videoId: 'winner', publishedAt: new Date().toISOString(), views: 10000, impressions: 12000, ctr: 8, retention: 90, averageViewDuration: 45, likes: 900 },
    { videoId: 'middle', publishedAt: new Date().toISOString(), views: 5000, impressions: 8000, ctr: 5, retention: 65, averageViewDuration: 30, likes: 300 },
    { videoId: 'underperformer', publishedAt: new Date().toISOString(), views: 1000, impressions: 4000, ctr: 2, retention: 30, averageViewDuration: 12, likes: 20 }
  ]);
  assert.equal(classified.find((video) => video.videoId === 'winner').classification, 'winner');
  assert.equal(classified.find((video) => video.videoId === 'underperformer').classification, 'underperformer');
});

test('does not classify a video without any measurable performance', () => {
  const classified = classifyPerformance([{ videoId: 'new', views: 0, impressions: 0, ctr: 0, retention: 0, likes: 0 }]);
  assert.equal(classified[0].classification, 'underperformer');
});

test('keeps Shorts and long-form performance medians format-specific', () => {
  const classified = classifyPerformance([
    { videoId: 'short-low', format: 'shorts', publishedAt: new Date().toISOString(), views: 100, likes: 10, ctr: 2, retention: 30, averageViewDuration: 10 },
    { videoId: 'short-mid', format: 'shorts', publishedAt: new Date().toISOString(), views: 200, likes: 20, ctr: 4, retention: 50, averageViewDuration: 20 },
    { videoId: 'short-high', format: 'shorts', publishedAt: new Date().toISOString(), views: 300, likes: 30, ctr: 6, retention: 70, averageViewDuration: 30 },
    { videoId: 'long-low', format: 'longForm', publishedAt: new Date().toISOString(), views: 10000, likes: 1000, ctr: 2, retention: 30, averageViewDuration: 10 },
    { videoId: 'long-mid', format: 'longForm', publishedAt: new Date().toISOString(), views: 20000, likes: 2000, ctr: 4, retention: 50, averageViewDuration: 20 },
    { videoId: 'long-high', format: 'longForm', publishedAt: new Date().toISOString(), views: 30000, likes: 3000, ctr: 6, retention: 70, averageViewDuration: 30 },
    { videoId: 'format-unknown', format: 'unknown', publishedAt: new Date().toISOString(), views: 1000000, likes: 100000, ctr: 10, retention: 90, averageViewDuration: 90 }
  ]);
  assert.equal(classified.find((video) => video.videoId === 'short-mid').performanceScore, 1);
  assert.equal(classified.find((video) => video.videoId === 'long-mid').performanceScore, 1);
  assert.equal(classified.some((video) => video.videoId === 'format-unknown'), false);
});

test('initializes independent Level 0 state for Shorts and long-form formats', () => {
  const memory = new BrainMemory({ channelId: 'UCexperiment-state' });
  assert.equal(memory.formatStates.shorts.experimentLevel, 0);
  assert.equal(memory.formatStates.longForm.experimentLevel, 0);
  memory.formatStates.shorts.experimentLevel = 2;
  assert.equal(memory.formatStates.longForm.experimentLevel, 0);
  assert.equal(memory.formatStates.shorts.activeExperiment, null);
});

test('uses format rolling medians and unique viewers rather than a viral peak for promotion', () => {
  const now = new Date('2026-12-15T10:00:00Z');
  const baseline = [
    { videoId: 'b1', format: 'shorts', views: 100, uniqueViewers: 10 },
    { videoId: 'b2', format: 'shorts', views: 120, uniqueViewers: 12 },
    { videoId: 'viral', format: 'shorts', views: 100000, uniqueViewers: 10000 }
  ];
  const state = {
    experimentLevel: 0,
    activeExperiment: {
      format: 'shorts', levelTarget: 1, variableChanged: 'topicBucket', hypothesis: 'A controlled niche topic test',
      contentBucket: 'niche topic', startedAt: new Date(now.getTime() - 5 * 86400000),
      evaluationWindowDays: 4, minVideosToEvaluate: 3, baselinePeakViews: 100000,
      baselineRollingMedianViews: 120, baselineUniqueViewers: 12, baselineAvdSeconds: 20,
      baselineApvPct: 50, baselineChoseToViewOrCtrPct: 4, baselineSubscriberGain: 0,
      baselineLikeRate: 0.05, videosTested: []
    }
  };
  const tested = [
    { videoId: 't1', format: 'shorts', publishedAt: new Date(now.getTime() - 4 * 86400000), views: 125, uniqueViewers: 14, averageViewDuration: 22, retention: 55, likes: 7, subscriberGain: 1 },
    { videoId: 't2', format: 'shorts', publishedAt: new Date(now.getTime() - 3 * 86400000), views: 130, uniqueViewers: 15, averageViewDuration: 22, retention: 55, likes: 7, subscriberGain: 1 },
    { videoId: 't3', format: 'shorts', publishedAt: new Date(now.getTime() - 2 * 86400000), views: 150000, uniqueViewers: 15000, averageViewDuration: 22, retention: 55, likes: 7500, subscriberGain: 100 }
  ];
  const result = updateFormatExperiment('shorts', state, [...baseline, ...tested], {}, now);
  assert.equal(state.activeExperiment.baselineRollingMedianViews, 120);
  assert.equal(result.outcome, 'promote');
  assert.equal(result.state.experimentLevel, 1);
  assert.equal(result.state.activeExperiment, null);
});

test('holds the current level until its evaluation window and sample minimum are met', () => {
  const now = new Date('2026-12-15T10:00:00Z');
  const activeExperiment = {
    format: 'shorts', levelTarget: 1, variableChanged: 'topicBucket', hypothesis: 'Test',
    startedAt: new Date(now.getTime() - 2 * 86400000), evaluationWindowDays: 4,
    minVideosToEvaluate: 3, videosTested: []
  };
  const videos = [1, 2, 3].map((id) => ({
    videoId: `v${id}`, format: 'shorts',
    publishedAt: new Date(now.getTime() - (3 - id) * 86400000), views: 100, uniqueViewers: 10
  }));
  const result = updateFormatExperiment('shorts', { experimentLevel: 0, activeExperiment }, videos, {}, now);
  assert.equal(result.outcome, 'active');
  assert.equal(result.state.experimentLevel, 0);
  assert.equal(result.state.activeExperiment.videosTested.length, 3);
});

test('allows minor non-target retention loss when target retention and subscriber conversion rise', () => {
  const now = new Date('2026-12-15T10:00:00Z');
  const activeExperiment = {
    format: 'shorts', levelTarget: 1, variableChanged: 'topicBucket', hypothesis: 'Reach the intended audience',
    contentBucket: 'audience-aligned', startedAt: new Date(now.getTime() - 5 * 86400000),
    evaluationWindowDays: 4, minVideosToEvaluate: 3, baselinePeakViews: 1000,
    baselineRollingMedianViews: 100, baselineUniqueViewers: 10, baselineAvdSeconds: 20,
    baselineApvPct: 50, baselineChoseToViewOrCtrPct: 5, baselineSubscriberGain: 5,
    baselineLikeRate: 0.05, videosTested: []
  };
  const videos = [
    { videoId: 'target-1', format: 'shorts', publishedAt: new Date(now.getTime() - 4 * 86400000), views: 110, uniqueViewers: 12, averageViewDuration: 10, retention: 25, likes: 6, subscriberGain: 1 },
    { videoId: 'target-2', format: 'shorts', publishedAt: new Date(now.getTime() - 3 * 86400000), views: 115, uniqueViewers: 13, averageViewDuration: 10, retention: 25, likes: 6, subscriberGain: 1 },
    { videoId: 'target-3', format: 'shorts', publishedAt: new Date(now.getTime() - 2 * 86400000), views: 1200, uniqueViewers: 500, averageViewDuration: 10, retention: 25, likes: 60, subscriberGain: 1 }
  ];
  const result = updateFormatExperiment('shorts', { experimentLevel: 0, activeExperiment }, videos, {
    targetAudienceRetentionRising: true,
    targetSubscriberConversionRising: true
  }, now);
  assert.equal(result.outcome, 'promote');
});

test('does not promote or roll back when unique-viewer evidence is unavailable', () => {
  const now = new Date('2026-12-15T10:00:00Z');
  const activeExperiment = {
    format: 'shorts', levelTarget: 1, variableChanged: 'topicBucket', hypothesis: 'Test',
    contentBucket: 'topic', startedAt: new Date(now.getTime() - 5 * 86400000),
    evaluationWindowDays: 4, minVideosToEvaluate: 3, baselinePeakViews: 100,
    baselineRollingMedianViews: 50, baselineUniqueViewers: 0, baselineAvdSeconds: 20,
    baselineApvPct: 50, baselineLikeRate: 0.05, videosTested: []
  };
  const videos = [1, 2, 3].map((id) => ({
    videoId: `no-unique-${id}`, format: 'shorts',
    publishedAt: new Date(now.getTime() - (4 - id) * 86400000),
    views: 100 + id, averageViewDuration: 20, retention: 50, likes: 6, subscriberGain: 1
  }));
  const result = updateFormatExperiment('shorts', { activeExperiment }, videos, {}, now);
  assert.equal(result.outcome, 'inconclusive');
  assert.equal(result.state.experimentLevel, 0);
  assert.match(result.state.activeExperiment.evaluationStatus, /unique-viewer/);
});

test('diagnoses search, audience reach, returning-viewer and balanced-audience patterns', () => {
  const state = { audienceProfile: { externalAudienceThemes: ['seasonal science'] }, blacklistedExperiments: [] };
  const searchDiagnosis = diagnoseExperiment({
    signals: { weakYouTubeSearch: true }, searchTerms: ['grow basil indoors']
  }, state);
  assert.equal(searchDiagnosis.variableChanged, 'titlePattern');
  assert.match(searchDiagnosis.hypothesis, /grow basil indoors/);
  assert.equal(diagnoseExperiment({ signals: { weakYouTubeSearch: true } }, state).hold, true);
  assert.equal(diagnoseExperiment({ signals: { lowChoseToView: true } }, state).variableChanged, 'hookStyle');
  assert.equal(diagnoseExperiment({ viewerTypes: { regularShare: 0.05, casualShare: 0.1 } }, state).variableChanged, 'pacingLoop');
  assert.equal(diagnoseExperiment({
    signals: { stalledNewViewers: true }, viewerTypes: { newShare: 0.8, regularShare: 0.05 }
  }, state).variableChanged, 'pacingLoop');
  assert.equal(diagnoseExperiment({
    viewerTypes: { newShare: 0.4, casualShare: 0.35, regularShare: 0.25 }
  }, state).hold, true);
  assert.equal(diagnoseExperiment({
    viewerTypes: { newShare: 0, casualShare: 0, regularShare: 0 },
    viewerMixAvailable: false
  }, state).variableChanged, 'topicBucket');
});

test('rolls back failed experiments and permanently excludes their tactic', () => {
  const now = new Date('2026-12-15T10:00:00Z');
  const state = {
    experimentLevel: 1,
    activeExperiment: {
      format: 'shorts', levelTarget: 2, variableChanged: 'topicBucket',
      hypothesis: 'Test one adjacent, audience-aligned topic bucket while holding the channel signature steady.', contentBucket: 'seasonal science',
      startedAt: new Date(now.getTime() - 5 * 86400000), evaluationWindowDays: 4,
      minVideosToEvaluate: 3, baselineRollingMedianViews: 1000, baselineUniqueViewers: 100,
      baselineAvdSeconds: 20, baselineApvPct: 50, videosTested: []
    }
  };
  const videos = [1, 2, 3].map((id) => ({
    videoId: `failed-${id}`, format: 'shorts',
    publishedAt: new Date(now.getTime() - (4 - id) * 86400000),
    views: 500, uniqueViewers: 40, averageViewDuration: 15, retention: 35
  }));
  const result = updateFormatExperiment('shorts', state, videos, {}, now);
  assert.equal(result.outcome, 'rollback');
  assert.equal(result.state.activeExperiment, null);
  assert.equal(result.state.blacklistedExperiments.length, 1);
  assert.match(result.newMistakeRule, /Do not repeat blacklisted/);
  const next = diagnoseExperiment({}, result.state);
  assert.notEqual(next.hypothesis, 'Test one adjacent, audience-aligned topic bucket while holding the channel signature steady.');
});

test('rolls back metadata experiments immediately after a sharp CTR decline', () => {
  const now = new Date('2026-12-15T10:00:00Z');
  const state = {
    activeExperiment: {
      format: 'shorts', levelTarget: 1, variableChanged: 'titlePattern',
      hypothesis: 'Try a new main title pattern', contentBucket: 'topic',
      startedAt: new Date(now.getTime() - 86400000), evaluationWindowDays: 4,
      minVideosToEvaluate: 3, baselineChoseToViewOrCtrPct: 8, videosTested: []
    }
  };
  const result = updateFormatExperiment('shorts', state, [{
    videoId: 'ctr-drop', format: 'shorts', publishedAt: now, ctr: 5, views: 100
  }], {}, now);
  assert.equal(result.outcome, 'rollback');
  assert.equal(result.state.blacklistedExperiments.length, 1);
});

test('starts a Level 2 single-variable experiment after a post-hold plateau', () => {
  const now = new Date('2026-12-15T10:00:00Z');
  const state = {
    experimentLevel: 1,
    lockedWinningFormula: { levelUnlocked: 1, themeBucket: 'proven niche' },
    plateauState: {
      consecutiveStalls: 2,
      holdUntil: new Date(now.getTime() - 86400000),
      lastEvaluatedVideoId: 'plateau-2'
    }
  };
  const videos = [
    { videoId: 'base-1', format: 'shorts', publishedAt: new Date(now.getTime() - 6 * 86400000), views: 1000 },
    { videoId: 'base-2', format: 'shorts', publishedAt: new Date(now.getTime() - 5 * 86400000), views: 1000 },
    { videoId: 'base-3', format: 'shorts', publishedAt: new Date(now.getTime() - 4 * 86400000), views: 1000 },
    { videoId: 'plateau-1', format: 'shorts', publishedAt: new Date(now.getTime() - 3 * 86400000), views: 100 },
    { videoId: 'plateau-2', format: 'shorts', publishedAt: new Date(now.getTime() - 2 * 86400000), views: 100 },
    { videoId: 'plateau-3', format: 'shorts', publishedAt: new Date(now.getTime() - 86400000), views: 100 }
  ];
  const result = updateFormatExperiment('shorts', state, videos, {}, now);
  assert.equal(result.outcome, 'started');
  assert.equal(result.state.activeExperiment.levelTarget, 2);
  assert.ok(['hookStyle', 'titlePattern', 'topicBucket', 'pacingLoop'].includes(result.state.activeExperiment.variableChanged));
  assert.equal(result.state.activeExperiment.minVideosToEvaluate, 3);
});
