import assert from 'node:assert/strict';
import test from 'node:test';
import CompetitorInsight from '../models/CompetitorInsight.js';
import {
  applyAutomatedCompetitorRecommendations, calculateViralOutliers, discoverCompetitors,
  DEFAULT_MINIMUM_OUTLIER_VIEWS, formatIst,
  getCooldownStatus, mergeChannelKeywords, rankDiscoveredCompetitors
} from './competitor_engine.js';

const now = new Date('2026-01-15T12:00:00.000Z');

test('competitor config automation defaults SEO on and metadata off', () => {
  const config = new CompetitorInsight({
    channel_id: 'UCchannel',
    record_type: 'config'
  });
  assert.equal(config.auto_apply_seo, true);
  assert.equal(config.auto_apply_metadata, false);
  assert.equal(config.minimum_outlier_views, DEFAULT_MINIMUM_OUTLIER_VIEWS);
  assert.equal(config.auto_discover_competitors, true);
  assert.equal(config.last_successful_scan_date_ist, '');
  assert.equal(config.last_scan_attempt_at, null);
  assert.equal(config.last_discovery_attempt_at, null);
  assert.equal(config.analysis_status, 'idle');
});

test('competitor discovery ranks recent leaders and fast risers, preserves manual pins, and caches searches', async () => {
  const targetId = `UC${'a'.repeat(22)}`;
  const manualId = `UC${'z'.repeat(22)}`;
  const oldAutoId = `UC${'b'.repeat(22)}`;
  const candidateIds = ['b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'n']
    .map((letter) => `UC${letter.repeat(22)}`);
  const videos = candidateIds.map((id, index) => {
    const ageHours = id === candidateIds[1] ? 24 * 20 : id === candidateIds[2] ? 12 : 24 * 4;
    const views = id === oldAutoId ? 100 : id === candidateIds[1] ? 1000000 : id === candidateIds[2] ? 80000 : 10000 + index;
    return {
      id: `video-${index}`,
      snippet: {
        channelId: id,
        channelTitle: `Hindi Channel ${index}`,
        publishedAt: new Date(now.getTime() - ageHours * 3600000).toISOString()
      },
      statistics: { viewCount: String(views) }
    };
  });
  videos.push({
    id: 'target-video',
    snippet: { channelId: targetId, publishedAt: new Date(now.getTime() - 3600000).toISOString() },
    statistics: { viewCount: '500000' }
  });
  const searchItems = videos.map((video) => ({
    id: { videoId: video.id },
    snippet: video.snippet
  }));
  const channelItems = candidateIds.map((id, index) => ({
    id,
    snippet: { title: `Hindi Channel ${index}` },
    statistics: { subscriberCount: String(index ? index * 1000 : 5000000) }
  }));
  let searchCalls = 0;
  const discoveryLogs = [];
  let savedConfig = {
    channel_id: targetId,
    niche: '',
    seed_keywords: [],
    competitor_channel_ids: [manualId, oldAutoId],
    manual_competitor_channel_ids: [manualId],
    competitor_sources: [
      { channel_id: manualId, source: 'manual', auto_discovered: false },
      { channel_id: oldAutoId, source: 'auto', auto_discovered: true, average_views: 1000 }
    ],
    last_discovery_at: null
  };
  let searchParams;
  const youtube = {
    search: {
      list: async (params) => {
        searchCalls += 1;
        searchParams = params;
        return { data: { items: searchItems } };
      }
    },
    videos: { list: async () => ({ data: { items: videos } }) },
    channels: { list: async () => ({ data: { items: channelItems } }) }
  };
  const options = {
    now,
    loadConfig: async () => ({ ...savedConfig }),
    loadProfile: async () => ({
      channelId: targetId,
      niche: 'folklore',
      language: 'Hindi',
      metadataBlueprint: { coreTags: ['ancient India'] }
    }),
    getAuth: async (id) => {
      assert.equal(id, targetId);
      return {};
    },
    createYoutube: () => youtube,
    logDiscovery: (message) => discoveryLogs.push(message),
    saveConfig: async (_id, update) => {
      savedConfig = { ...savedConfig, ...update };
      return { ...savedConfig };
    }
  };

  const result = await discoverCompetitors(targetId, options);
  assert.equal(searchCalls, 1);
  assert.equal(searchParams.q, 'folklore | ancient India');
  assert.equal(searchParams.order, 'viewCount');
  assert.equal(searchParams.type, 'video');
  assert.equal(searchParams.maxResults, 25);
  assert.equal(searchParams.relevanceLanguage, 'hi');
  assert.equal(searchParams.publishedAfter, new Date(now.getTime() - 30 * 86400000).toISOString());
  assert.equal(result.config.competitor_channel_ids.length, 10);
  assert.equal(result.config.competitor_channel_ids[0], manualId);
  assert.ok(result.discovered.includes(candidateIds[1]));
  assert.ok(result.discovered.includes(candidateIds[2]));
  assert.ok(!result.discovered.includes(oldAutoId));
  assert.equal(result.config.competitor_sources.find((source) => source.channel_id === manualId).source, 'manual');
  assert.equal(result.config.competitor_sources.find((source) => source.channel_id === candidateIds[1]).auto_discovered, true);
  assert.equal(result.config.last_discovery_at.getTime(), now.getTime());
  assert.ok(discoveryLogs.some((message) =>
    message.includes('q="folklore | ancient India"') && message.includes('filtered_candidate_count=11')
  ));

  const cached = await discoverCompetitors(targetId, {
    ...options,
    now: new Date(now.getTime() + 86400000)
  });
  assert.equal(cached.cached, true);
  assert.equal(searchCalls, 1);
});

test('discovery retries the primary keyword, then broadens to 90 days without language restriction', async () => {
  const targetId = `UC${'a'.repeat(22)}`;
  const candidateIds = ['b', 'c', 'd', 'e', 'f', 'g'].map((letter) => `UC${letter.repeat(22)}`);
  const publishedAt = (daysAgo) => new Date(now.getTime() - daysAgo * 86400000).toISOString();
  const videoItems = candidateIds.map((id, index) => ({
    id: `video-${index}`,
    snippet: {
      channelId: id,
      channelTitle: `Rising ${index}`,
      publishedAt: publishedAt(index < 2 ? 5 : 60)
    },
    statistics: { viewCount: String(10000 + index * 1000) }
  }));
  const searchVideo = (video) => ({ id: { videoId: video.id }, snippet: video.snippet });
  const calls = [];
  const discoveryLogs = [];
  let savedConfig = {
    channel_id: targetId,
    niche: 'Chanakya Niti Marg',
    seed_keywords: ['Chanakya Niti Marg, Hindi quotes, spiritual wisdom'],
    manual_competitor_channel_ids: [],
    competitor_channel_ids: [],
    competitor_sources: [],
    last_discovery_at: null
  };
  const youtube = {
    search: {
      list: async (params) => {
        calls.push(params);
        if (calls.length === 1) return { data: { items: [] } };
        if (calls.length === 2) return { data: { items: videoItems.slice(0, 2).map(searchVideo) } };
        return { data: { items: videoItems.map(searchVideo) } };
      }
    },
    videos: { list: async () => ({ data: { items: videoItems } }) },
    channels: {
      list: async () => ({
        data: {
          items: candidateIds.map((id) => ({
            id,
            snippet: { title: `Rising ${candidateIds.indexOf(id)}` },
            statistics: { subscriberCount: '1000' }
          }))
        }
      })
    }
  };
  const result = await discoverCompetitors(targetId, {
    now,
    loadConfig: async () => ({ ...savedConfig }),
    loadProfile: async () => ({
      channelId: targetId,
      niche: 'General',
      language: 'Hindi',
      metadataBlueprint: { coreTags: [] }
    }),
    getAuth: async () => ({}),
    createYoutube: () => youtube,
    logDiscovery: (message) => discoveryLogs.push(message),
    saveConfig: async (_id, update) => {
      savedConfig = { ...savedConfig, ...update };
      return { ...savedConfig };
    }
  });

  assert.equal(calls.length, 3);
  assert.equal(calls[0].q, 'Chanakya Niti Marg | Hindi quotes');
  assert.equal(calls[0].maxResults, 25);
  assert.equal(calls[1].q, 'Chanakya Niti Marg');
  assert.equal(calls[1].relevanceLanguage, 'hi');
  assert.equal(calls[1].publishedAfter, publishedAt(30));
  assert.equal(calls[2].q, 'Chanakya Niti Marg');
  assert.equal(calls[2].publishedAfter, publishedAt(90));
  assert.equal(Object.hasOwn(calls[2], 'relevanceLanguage'), false);
  assert.equal(result.discovered.length, 6);
  assert.ok(result.discovered.includes(candidateIds[5]));
  assert.ok(discoveryLogs.some((message) =>
    message.includes('q="Chanakya Niti Marg | Hindi quotes"') &&
    message.includes('raw_search_result_count=0')
  ));
  assert.ok(discoveryLogs.some((message) =>
    message.includes('q="Chanakya Niti Marg"') &&
    message.includes('raw_search_result_count=8') &&
    message.includes('filtered_candidate_count=6')
  ));
});

test('Hindi discovery excludes Telugu-script channels and prioritizes Hindi language evidence', async () => {
  const targetId = `UC${'a'.repeat(22)}`;
  const hindiIds = ['b', 'c', 'd', 'e', 'f'].map((letter) => `UC${letter.repeat(22)}`);
  const teluguId = `UC${'g'.repeat(22)}`;
  const fallbackId = `UC${'h'.repeat(22)}`;
  const videos = [
    ...hindiIds.map((id, index) => ({
      id: `hindi-video-${index}`,
      snippet: {
        channelId: id,
        channelTitle: `Hindi Channel ${index}`,
        title: index === 0 ? '\u0915\u0925\u093e' : 'Hindi stories',
        description: '',
        publishedAt: new Date(now.getTime() - 2 * 86400000).toISOString()
      },
      statistics: { viewCount: String(index === 0 ? 1000 : 10000 - index * 1000) }
    })),
    {
      id: 'telugu-video',
      snippet: {
        channelId: teluguId,
        channelTitle: '\u0C24\u0C46\u0C32\u0C41\u0C17\u0C41 Channel',
        title: '\u0C24\u0C46\u0C32\u0C41\u0C17\u0C41 video',
        description: '',
        publishedAt: new Date(now.getTime() - 2 * 86400000).toISOString()
      },
      statistics: { viewCount: '500000' }
    },
    {
      id: 'fallback-video',
      snippet: {
        channelId: fallbackId,
        channelTitle: 'Hindi Channel',
        title: 'Hindi gyaan',
        description: '',
        publishedAt: new Date(now.getTime() - 3 * 86400000).toISOString()
      },
      statistics: { viewCount: '8000' }
    }
  ];
  const searchItems = videos.slice(0, hindiIds.length + 1)
    .map((video) => ({ id: { videoId: video.id }, snippet: video.snippet }));
  const channelItems = [
    ...hindiIds.map((id, index) => ({
      id,
      snippet: {
        title: `Hindi Channel ${index}`,
        description: index === 0
          ? 'Bhakti stories and Hindi kahani'
          : index === hindiIds.length - 1
            ? '\u0C24\u0C46\u0C32\u0C41\u0C17\u0C41 description'
            : 'English description'
      },
      statistics: { subscriberCount: '1000' }
    })),
    {
      id: teluguId,
      snippet: {
        title: '\u0C24\u0C46\u0C32\u0C41\u0C17\u0C41 Channel',
        description: '\u0C24\u0C46\u0C32\u0C41\u0C17\u0C41 description'
      },
      statistics: { subscriberCount: '1000000' }
    },
    {
      id: fallbackId,
      snippet: { title: 'Hindi Channel', description: 'Hindi gyaan' },
      statistics: { subscriberCount: '1000' }
    }
  ];
  let searchCalls = 0;
  const searchParams = [];
  const result = await discoverCompetitors(targetId, {
    now,
    loadConfig: async () => ({
      channel_id: targetId,
      niche: 'stories',
      seed_keywords: [],
      manual_competitor_channel_ids: [],
      competitor_channel_ids: [],
      competitor_sources: [],
      last_discovery_at: null
    }),
    loadProfile: async () => ({
      channelId: targetId,
      niche: 'stories',
      language: 'Hindi',
      metadataBlueprint: { coreTags: [] }
    }),
    getAuth: async () => ({}),
    createYoutube: () => ({
      search: {
        list: async (params) => {
          searchCalls += 1;
          searchParams.push(params);
          return { data: { items: searchCalls === 1
            ? searchItems
            : videos.map((video) => ({ id: { videoId: video.id }, snippet: video.snippet })) } };
        }
      },
      videos: { list: async () => ({ data: { items: videos } }) },
      channels: { list: async () => ({ data: { items: channelItems } }) }
    }),
    saveConfig: async (_id, update) => ({ channel_id: targetId, ...update })
  });

  assert.equal(searchCalls, 2);
  assert.equal(searchParams[1].publishedAfter, new Date(now.getTime() - 90 * 86400000).toISOString());
  assert.equal(Object.hasOwn(searchParams[1], 'relevanceLanguage'), false);
  assert.equal(result.discovered.length, 5);
  assert.ok(result.discovered.every((id) => hindiIds.includes(id) || id === fallbackId));
  assert.ok(result.discovered.includes(fallbackId));
  assert.ok(!result.discovered.includes(hindiIds[hindiIds.length - 1]));
  assert.ok(!result.discovered.includes(teluguId));
  assert.equal(result.config.competitor_sources[0].channel_id, hindiIds[0]);
  assert.ok(result.config.competitor_sources[0].average_views <
    result.config.competitor_sources[1].average_views);
});

test('discovery ranking excludes stale videos and measures recent velocity', () => {
  const channelId = `UC${'x'.repeat(22)}`;
  const ranked = rankDiscoveredCompetitors([
    {
      snippet: { channelId, publishedAt: new Date(now.getTime() - 3600000).toISOString() },
      statistics: { viewCount: '1200' }
    },
    {
      snippet: { channelId, publishedAt: new Date(now.getTime() - 31 * 86400000).toISOString() },
      statistics: { viewCount: '500000' }
    }
  ], [], now);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].recent_video_count, 1);
  assert.equal(ranked[0].views_per_hour, 1200);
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

test('minimum outlier view floor suppresses low-view videos and is configurable', () => {
  const videos = [
    { competitor_channel_id: 'UCone', views: 100, published_at: '2026-01-15T11:00:00.000Z' },
    ...Array.from({ length: 9 }, () => ({
      competitor_channel_id: 'UCone',
      views: 10,
      published_at: '2026-01-01T12:00:00.000Z'
    }))
  ];

  const scored = calculateViralOutliers(videos, now);
  assert.ok(scored[0].baseline_multiplier >= 3);
  assert.equal(scored[0].viral_outlier, false);
  assert.equal(scored[0].viral_reason, '');

  assert.equal(calculateViralOutliers(videos, now, 50)[0].viral_outlier, true);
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
