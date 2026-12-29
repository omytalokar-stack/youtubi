import assert from 'node:assert/strict';
import test from 'node:test';
import CompetitorInsight from '../models/CompetitorInsight.js';
import {
  applyAutomatedCompetitorRecommendations, calculateViralOutliers, formatIst, getCooldownStatus,
  mergeChannelKeywords
} from './competitor_engine.js';

const now = new Date('2026-01-15T12:00:00.000Z');

test('competitor config automation defaults SEO on and metadata off', () => {
  const config = new CompetitorInsight({
    channel_id: 'UCchannel',
    record_type: 'config'
  });
  assert.equal(config.auto_apply_seo, true);
  assert.equal(config.auto_apply_metadata, false);
});

test('competitor outlier scoring uses each competitor average and flags 3x videos', () => {
  const videos = [
    { competitor_channel_id: 'UCone', views: 100000, published_at: '2026-01-10T12:00:00.000Z' },
    ...Array.from({ length: 9 }, () => ({
      competitor_channel_id: 'UCone',
      views: 10000,
      published_at: '2026-01-01T12:00:00.000Z'
    })),
    { competitor_channel_id: 'UCtwo', views: 5000, published_at: '2026-01-10T12:00:00.000Z' }
  ];

  const scored = calculateViralOutliers(videos, now);
  assert.equal(scored[0].baseline_average_views, 19000);
  assert.equal(scored[0].viral_outlier, true);
  assert.equal(scored[0].viral_reason, '3x-or-higher baseline');
  assert.equal(scored[10].baseline_average_views, 5000);
  assert.equal(scored[10].viral_outlier, false);
});

test('competitor outlier scoring flags recent high view velocity independently', () => {
  const videos = [
    { competitor_channel_id: 'UCone', views: 1500, published_at: '2026-01-15T11:00:00.000Z' },
    ...Array.from({ length: 9 }, () => ({
      competitor_channel_id: 'UCone',
      views: 10000,
      published_at: '2026-01-01T12:00:00.000Z'
    }))
  ];

  const scored = calculateViralOutliers(videos, now);
  assert.equal(scored[0].baseline_multiplier, 0.16);
  assert.equal(scored[0].viral_outlier, true);
  assert.equal(scored[0].viral_reason, 'high recent view velocity');
});

test('channel metadata cooldown is locked until the configured 14 to 30 day period passes', () => {
  const lastChange = new Date(now.getTime() - 13 * 86400000);
  const locked = getCooldownStatus({ cooldown_days: 14, last_metadata_change_at: lastChange }, now);
  assert.equal(locked.eligible_to_apply, false);
  assert.equal(locked.days_remaining, 1);
  assert.equal(getCooldownStatus({
    cooldown_days: 30,
    last_metadata_change_at: new Date(now.getTime() - 30 * 86400000)
  }, now).eligible_to_apply, true);
  assert.equal(getCooldownStatus({ cooldown_days: 7 }, now).cooldown_days, 14);
});

test('competitor publish timestamps are rendered in IST', () => {
  assert.match(formatIst('2026-01-15T12:00:00.000Z'), /5:30 pm/i);
});

test('live channel keyword merging preserves existing phrases and respects the API length limit', () => {
  assert.equal(
    mergeChannelKeywords('history "ancient India"', ['HISTORY', 'science fiction', 'new']),
    'history "ancient India" "science fiction" new'
  );
  const longKeywords = 'x'.repeat(498);
  assert.equal(mergeChannelKeywords(longKeywords, ['oversized addition']), longKeywords);
});

test('nightly automation defaults SEO on, applies validated rules, and keeps metadata off', async () => {
  const calls = [];
  const report = {
    fetched_at: now,
    adaptations: {
      suggested_topics: ['topic', { invalid: true }],
      script_hook_tweaks: ['hook'],
      seo_rule_updates: { title_patterns: ['title'], cumulative_tags: ['tag'] },
      proposed_channel_metadata_change: { metadata_change: { coreTags: ['metadata-tag'] } }
    }
  };
  const result = await applyAutomatedCompetitorRecommendations('UCchannel', report, {
    now,
    loadConfig: async () => ({}),
    applySeo: async (_channelId, payload) => calls.push(payload),
    saveAutomation: async () => {}
  });

  assert.deepEqual(calls, [{
    suggested_topics: ['topic'],
    script_hook_tweaks: ['hook'],
    title_patterns: ['title'],
    tags: ['tag']
  }]);
  assert.equal(result.auto_apply_seo, true);
  assert.equal(result.seo_status, 'applied');
  assert.equal(result.auto_apply_metadata, false);
  assert.equal(result.metadata_status, 'disabled');
});

test('nightly automation applies metadata only when enabled and cooldown has expired', async () => {
  const calls = [];
  const report = {
    fetched_at: now,
    adaptations: {
      seo_rule_updates: {},
      proposed_channel_metadata_change: { metadata_change: { coreTags: ['tag-a', 'tag-b'] } }
    }
  };
  const config = {
    auto_apply_seo: false,
    auto_apply_metadata: true,
    cooldown_days: 14,
    last_metadata_change_at: new Date(now.getTime() - 14 * 86400000)
  };
  const result = await applyAutomatedCompetitorRecommendations('UCchannel', report, {
    now,
    loadConfig: async () => config,
    applyMetadata: async (_channelId, payload) => calls.push(payload),
    saveAutomation: async () => {}
  });

  assert.deepEqual(calls, [{ coreTags: ['tag-a', 'tag-b'] }]);
  assert.equal(result.seo_status, 'disabled');
  assert.equal(result.metadata_status, 'applied');
  assert.equal(result.metadata_cooldown.eligible_to_apply, false);
  assert.equal(result.metadata_cooldown.last_metadata_change_at.getTime(), now.getTime());
});

test('nightly metadata automation skips an unexpired cooldown without blocking SEO', async () => {
  const calls = [];
  const report = {
    fetched_at: now,
    adaptations: {
      suggested_topics: ['topic'],
      seo_rule_updates: { title_patterns: [], cumulative_tags: [] },
      proposed_channel_metadata_change: { metadata_change: { coreTags: ['tag'] } }
    }
  };
  const result = await applyAutomatedCompetitorRecommendations('UCchannel', report, {
    now,
    loadConfig: async () => ({
      auto_apply_seo: true,
      auto_apply_metadata: true,
      cooldown_days: 14,
      last_metadata_change_at: new Date(now.getTime() - 13 * 86400000)
    }),
    applySeo: async (_channelId, payload) => calls.push(payload),
    saveAutomation: async () => {}
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].suggested_topics, ['topic']);
  assert.equal(result.seo_status, 'applied');
  assert.equal(result.metadata_status, 'skipped_cooldown');
});
