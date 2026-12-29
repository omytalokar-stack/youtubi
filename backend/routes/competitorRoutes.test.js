import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test from 'node:test';
import { createCompetitorRouter } from './competitorRoutes.js';

const channelId = `UC${'a'.repeat(22)}`;
const competitorId = `UC${'b'.repeat(22)}`;

async function createServer(dependencies) {
  const app = express();
  app.use(express.json());
  app.use('/api/competitors', createCompetitorRouter(dependencies));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

test('competitor config updates remain scoped to the requested connected channel', async () => {
  const calls = [];
  const server = await createServer({
    verifyConnectedChannel: async (id) => id === channelId,
    ensureCompetitorConfig: async (id) => ({ channel_id: id, competitor_channel_ids: [] }),
    resolveCompetitorChannelIds: async (id, inputs) => {
      calls.push({ type: 'resolve', channelId: id, inputs });
      return [competitorId];
    },
    updateCompetitorConfig: async (id, input) => {
      calls.push({ type: 'update', channelId: id, input });
      return { channel_id: id, ...input };
    }
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/competitors/${channelId}/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        niche: 'science',
        competitor_channel_ids: ['@science'],
        auto_discover_competitors: true,
        auto_apply_seo: true,
        auto_apply_metadata: false,
        minimum_outlier_views: 2500
      })
    });
    assert.equal(response.status, 200);
    assert.deepEqual(calls, [
      { type: 'resolve', channelId, inputs: ['@science'] },
      {
        type: 'update',
        channelId,
        input: {
          niche: 'science',
          competitor_channel_ids: [competitorId],
          auto_discover_competitors: true,
          auto_apply_seo: true,
          auto_apply_metadata: false,
          minimum_outlier_views: 2500
        }
      }
    ]);
    assert.equal((await response.json()).config.channel_id, channelId);

    const invalidToggle = await fetch(`http://127.0.0.1:${server.address().port}/api/competitors/${channelId}/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ auto_apply_metadata: 'yes' })
    });
    assert.equal(invalidToggle.status, 400);

    const invalidViewFloor = await fetch(`http://127.0.0.1:${server.address().port}/api/competitors/${channelId}/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ minimum_outlier_views: -1 })
    });
    assert.equal(invalidViewFloor.status, 400);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('competitor config accepts an empty manual list when auto-discovery is enabled', async () => {
  const server = await createServer({
    verifyConnectedChannel: async () => true,
    ensureCompetitorConfig: async (id) => ({ channel_id: id, competitor_channel_ids: [] }),
    resolveCompetitorChannelIds: async (_id, inputs) => inputs,
    updateCompetitorConfig: async (id, input) => ({ channel_id: id, ...input })
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/competitors/${channelId}/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ competitor_channel_ids: [], auto_discover_competitors: true })
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual(result.config.competitor_channel_ids, []);
    assert.equal(result.config.auto_discover_competitors, true);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('manual auto-discover endpoint forces discovery and returns channel-scoped results', async () => {
  let discoveryArgs;
  const server = await createServer({
    verifyConnectedChannel: async (id) => id === channelId,
    ensureCompetitorConfig: async (id) => ({ channel_id: id, competitor_channel_ids: [] }),
    discoverCompetitors: async (id, options) => {
      discoveryArgs = { id, options };
      return {
        config: { channel_id: id, competitor_channel_ids: [competitorId] },
        discovered: [competitorId],
        cached: false
      };
    }
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/competitors/${channelId}/discover`, {
      method: 'POST'
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      config: { channel_id: channelId, competitor_channel_ids: [competitorId] },
      discovered: [competitorId],
      cached: false
    });
    assert.deepEqual(discoveryArgs, { id: channelId, options: { force: true } });
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('competitor config rejects invalid IDs and self-competition', async () => {
  const server = await createServer({
    verifyConnectedChannel: async () => true,
    ensureCompetitorConfig: async (id) => ({ channel_id: id, competitor_channel_ids: [] }),
    resolveCompetitorChannelIds: async (_id, inputs) => inputs,
    updateCompetitorConfig: async () => assert.fail('invalid competitor config must not be persisted')
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/competitors/${channelId}/config`;
    const invalid = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ competitor_channel_ids: ['not-a-channel'] })
    });
    assert.equal(invalid.status, 400);

    const self = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ competitor_channel_ids: [channelId] })
    });
    assert.equal(self.status, 400);
    assert.match((await self.json()).error, /cannot be its own competitor/i);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('nightly competitor scan requires the configured cron secret', async (t) => {
  const previousSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'competitor-test-secret';
  t.after(() => {
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
  });
  const server = await createServer();
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/competitors/cron-scan`, {
      method: 'POST'
    });
    assert.equal(response.status, 401);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('nightly cron runs scans sequentially and continues after one channel automation fails', async (t) => {
  const previousSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'competitor-test-secret';
  t.after(() => {
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
  });

  const secondChannelId = `UC${'c'.repeat(22)}`;
  const calls = [];
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  let summary;
  const server = await createServer({
    now: () => new Date('2026-01-15T20:30:00.000Z'),
    listConnectedChannels: async () => [{ channelId }, { channelId: secondChannelId }],
    ensureCompetitorConfig: async (id) => ({
      channel_id: id,
      auto_discover_competitors: false,
      competitor_channel_ids: [competitorId, secondChannelId, channelId, `UC${'d'.repeat(22)}`, `UC${'e'.repeat(22)}`]
    }),
    claimCronScan: async () => true,
    setAnalysisStatus: async () => {},
    analyzeCompetitorChannel: async (id) => {
      calls.push(`analyze:${id}`);
      return { channel_id: id };
    },
    applyAutomatedCompetitorRecommendations: async (id, report) => {
      assert.equal(report.channel_id, id);
      calls.push(`apply:${id}`);
      if (id === channelId) throw new Error('test automation failure');
    },
    onCronComplete: (result) => { summary = result; finish(); }
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/competitors/cron-scan`, {
      method: 'POST',
      headers: { 'x-cron-secret': 'competitor-test-secret' }
    });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { skipped: 0, completed: 0, failed: 0 });
    await Promise.race([
      finished,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Nightly test scan timed out.')), 2000))
    ]);
    assert.deepEqual(calls, [
      `analyze:${channelId}`,
      `apply:${channelId}`,
      `analyze:${secondChannelId}`,
      `apply:${secondChannelId}`
    ]);
    assert.deepEqual(summary, { skipped: 0, completed: 1, failed: 1 });
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('nightly cron skips before 2 AM IST unless force=true', async (t) => {
  const previousSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'competitor-test-secret';
  t.after(() => {
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
  });
  let analyzeCalls = 0;
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  const server = await createServer({
    now: () => new Date('2026-01-15T20:29:00.000Z'),
    listConnectedChannels: async () => [{ channelId }],
    ensureCompetitorConfig: async () => ({
      channel_id: channelId,
      auto_discover_competitors: false,
      competitor_channel_ids: [competitorId, `UC${'c'.repeat(22)}`, `UC${'d'.repeat(22)}`, `UC${'e'.repeat(22)}`, `UC${'f'.repeat(22)}`]
    }),
    claimCronScan: async () => true,
    setAnalysisStatus: async () => {},
    analyzeCompetitorChannel: async () => {
      analyzeCalls += 1;
      return {};
    },
    applyAutomatedCompetitorRecommendations: async () => {},
    onCronComplete: () => finish()
  });
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/competitors/cron-scan`;
    const headers = { 'x-cron-secret': 'competitor-test-secret' };
    const earlyResponse = await fetch(url, { method: 'POST', headers });
    assert.equal(earlyResponse.status, 200);
    assert.deepEqual(await earlyResponse.json(), { skipped: 1, completed: 0, failed: 0 });
    assert.equal(analyzeCalls, 0);

    const forcedResponse = await fetch(`${url}?force=true`, { method: 'POST', headers });
    assert.equal(forcedResponse.status, 202);
    await Promise.race([
      finished,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Forced competitor scan timed out.')), 2000))
    ]);
    assert.equal(analyzeCalls, 1);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('nightly cron auto-discovers when a channel has no saved competitors', async (t) => {
  const previousSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'competitor-test-secret';
  t.after(() => {
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
  });
  const config = {
    channel_id: channelId,
    auto_discover_competitors: true,
    manual_competitor_channel_ids: [],
    competitor_channel_ids: []
  };
  const calls = [];
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  let summary;
  const discoveredIds = [competitorId, ...['c', 'd', 'e', 'f'].map((letter) => `UC${letter.repeat(22)}`)];
  const server = await createServer({
    now: () => new Date('2026-01-15T20:30:00.000Z'),
    listConnectedChannels: async () => [{ channelId }],
    ensureCompetitorConfig: async () => ({ ...config }),
    claimCronScan: async () => true,
    discoverCompetitors: async (id, options) => {
      assert.equal(id, channelId);
      assert.deepEqual(options, {});
      calls.push('discover');
      config.competitor_channel_ids = discoveredIds;
      return { config: { ...config }, discovered: discoveredIds, cached: false };
    },
    setAnalysisStatus: async (_id, update) => Object.assign(config, update),
    analyzeCompetitorChannel: async () => {
      calls.push('analyze');
      assert.equal(config.competitor_channel_ids.length, 5);
      return { channel_id: channelId };
    },
    applyAutomatedCompetitorRecommendations: async () => calls.push('apply'),
    onCronComplete: (result) => { summary = result; finish(); }
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/competitors/cron-scan`, {
      method: 'POST',
      headers: { 'x-cron-secret': 'competitor-test-secret' }
    });
    assert.equal(response.status, 202);
    await Promise.race([
      finished,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Auto-discovery cron timed out.')), 2000))
    ]);
    assert.deepEqual(calls, ['discover', 'analyze', 'apply']);
    assert.deepEqual(summary, { skipped: 0, completed: 1, failed: 0 });
    assert.equal(config.last_successful_scan_date_ist, '2026-01-16');
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('nightly cron skips channels already scanned today in IST', async (t) => {
  const previousSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'competitor-test-secret';
  t.after(() => {
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
  });
  const activeChannelId = `UC${'g'.repeat(22)}`;
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  let analyzeCalls = 0;
  let summary;
  const server = await createServer({
    now: () => new Date('2026-01-15T20:30:00.000Z'),
    listConnectedChannels: async () => [{ channelId }, { channelId: activeChannelId }],
    ensureCompetitorConfig: async (id) => ({
      channel_id: id,
      competitor_channel_ids: [competitorId, `UC${'c'.repeat(22)}`, `UC${'d'.repeat(22)}`, `UC${'e'.repeat(22)}`, `UC${'f'.repeat(22)}`],
      last_successful_scan_date_ist: id === channelId ? '2026-01-16' : '',
      analysis_status: id === channelId ? 'completed' : 'running',
      last_scan_attempt_at: id === activeChannelId ? new Date('2026-01-15T20:20:00.000Z') : null
    }),
    claimCronScan: async () => assert.fail('completed or recently-running channels must not be claimed'),
    analyzeCompetitorChannel: async () => { analyzeCalls += 1; return {}; },
    onCronComplete: (result) => { summary = result; finish(); }
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/competitors/cron-scan`, {
      method: 'POST',
      headers: { 'x-cron-secret': 'competitor-test-secret' }
    });
    assert.equal(response.status, 202);
    await Promise.race([
      finished,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Already-scanned check timed out.')), 2000))
    ]);
    assert.deepEqual(summary, { skipped: 2, completed: 0, failed: 0 });
    assert.equal(analyzeCalls, 0);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('a failed nightly scan is retried on the next cron call and records success only after completion', async (t) => {
  const previousSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'competitor-test-secret';
  t.after(() => {
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
  });
  const todayIst = '2026-01-16';
  const attemptedAt = new Date('2026-01-15T20:30:00.000Z');
  const config = {
    channel_id: channelId,
    auto_discover_competitors: false,
    competitor_channel_ids: [competitorId, `UC${'c'.repeat(22)}`, `UC${'d'.repeat(22)}`, `UC${'e'.repeat(22)}`, `UC${'f'.repeat(22)}`],
    last_successful_scan_date_ist: '',
    last_scan_attempt_at: null,
    analysis_status: 'idle'
  };
  const summaries = [];
  const summaryWaiters = [];
  let analyzeCalls = 0;
  const waitForSummary = (count) => {
    if (summaries.length >= count) return Promise.resolve(summaries[count - 1]);
    return new Promise((resolve) => summaryWaiters.push({ count, resolve }));
  };
  const server = await createServer({
    now: () => attemptedAt,
    listConnectedChannels: async () => [{ channelId }],
    ensureCompetitorConfig: async () => ({ ...config }),
    claimCronScan: async (_id, date, time) => {
      if (config.last_successful_scan_date_ist === date) return false;
      if (config.analysis_status === 'running' &&
          new Date(config.last_scan_attempt_at).getTime() > time.getTime() - 15 * 60 * 1000) return false;
      config.analysis_status = 'running';
      config.last_scan_attempt_at = time;
      return true;
    },
    setAnalysisStatus: async (_id, update) => Object.assign(config, update),
    analyzeCompetitorChannel: async () => {
      analyzeCalls += 1;
      if (analyzeCalls === 1) throw new Error('Temporary competitor API failure.');
      return { channel_id: channelId };
    },
    applyAutomatedCompetitorRecommendations: async () => {},
    onCronComplete: (summary) => {
      summaries.push(summary);
      for (let index = summaryWaiters.length - 1; index >= 0; index -= 1) {
        if (summaries.length >= summaryWaiters[index].count) {
          summaryWaiters[index].resolve(summaries[summaryWaiters[index].count - 1]);
          summaryWaiters.splice(index, 1);
        }
      }
    }
  });
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/competitors/cron-scan`;
    const headers = { 'x-cron-secret': 'competitor-test-secret' };
    const first = await fetch(url, { method: 'POST', headers });
    assert.equal(first.status, 202);
    const firstSummary = await waitForSummary(1);
    assert.deepEqual(firstSummary, { skipped: 0, completed: 0, failed: 1 });
    assert.equal(config.analysis_status, 'failed');
    assert.equal(config.last_successful_scan_date_ist, '');

    config.analysis_status = 'idle';
    const second = await fetch(url, { method: 'POST', headers });
    assert.equal(second.status, 202);
    const secondSummary = await waitForSummary(2);
    assert.deepEqual(secondSummary, { skipped: 0, completed: 1, failed: 0 });
    assert.equal(config.analysis_status, 'completed');
    assert.equal(config.last_successful_scan_date_ist, todayIst);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('on-demand analysis does not invoke nightly auto-apply', async () => {
  let completed;
  const done = new Promise((resolve) => { completed = resolve; });
  let autoApplyCalls = 0;
  const server = await createServer({
    verifyConnectedChannel: async () => true,
    ensureCompetitorConfig: async (id) => ({
      channel_id: id,
      competitor_channel_ids: [competitorId, `UC${'c'.repeat(22)}`, `UC${'d'.repeat(22)}`, `UC${'e'.repeat(22)}`, `UC${'f'.repeat(22)}`]
    }),
    setAnalysisStatus: async (_id, update) => {
      if (update.analysis_status === 'completed') completed();
    },
    analyzeCompetitorChannel: async (id) => ({ channel_id: id }),
    applyAutomatedCompetitorRecommendations: async () => { autoApplyCalls += 1; }
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/competitors/${channelId}/analyze`, {
      method: 'POST'
    });
    assert.equal(response.status, 202);
    await Promise.race([
      done,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Manual test scan timed out.')), 2000))
    ]);
    assert.equal(autoApplyCalls, 0);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('on-demand analysis auto-discovers when no manual competitors are pinned', async () => {
  const config = {
    channel_id: channelId,
    auto_discover_competitors: true,
    manual_competitor_channel_ids: [],
    competitor_channel_ids: []
  };
  const calls = [];
  let completed;
  const done = new Promise((resolve) => { completed = resolve; });
  const discoveredIds = [competitorId, ...['c', 'd', 'e', 'f'].map((letter) => `UC${letter.repeat(22)}`)];
  const server = await createServer({
    verifyConnectedChannel: async () => true,
    ensureCompetitorConfig: async () => ({ ...config }),
    discoverCompetitors: async (id, options) => {
      assert.equal(id, channelId);
      calls.push('discover');
      config.competitor_channel_ids = discoveredIds;
      return { config: { ...config }, discovered: discoveredIds, cached: false };
    },
    setAnalysisStatus: async (_id, update) => {
      Object.assign(config, update);
      if (update.analysis_status === 'completed') completed();
    },
    analyzeCompetitorChannel: async () => {
      calls.push('analyze');
      assert.equal(config.competitor_channel_ids.length, 5);
      return { channel_id: channelId };
    },
    applyAutomatedCompetitorRecommendations: async () => assert.fail('manual analysis must not auto-apply')
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/competitors/${channelId}/analyze`, {
      method: 'POST'
    });
    assert.equal(response.status, 202);
    await Promise.race([
      done,
      new Promise((_, reject) => setTimeout(() => reject(new Error('On-demand discovery timed out.')), 2000))
    ]);
    assert.deepEqual(calls, ['discover', 'analyze']);
  } finally {
    server.close();
    await once(server, 'close');
  }
});
