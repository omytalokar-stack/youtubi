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
        auto_apply_seo: true,
        auto_apply_metadata: false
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
          auto_apply_seo: true,
          auto_apply_metadata: false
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
  const server = await createServer({
    listConnectedChannels: async () => [{ channelId }, { channelId: secondChannelId }],
    ensureCompetitorConfig: async (id) => ({
      channel_id: id,
      competitor_channel_ids: [competitorId, secondChannelId, channelId, `UC${'d'.repeat(22)}`, `UC${'e'.repeat(22)}`]
    }),
    setAnalysisStatus: async () => {},
    analyzeCompetitorChannel: async (id) => {
      calls.push(`analyze:${id}`);
      return { channel_id: id };
    },
    applyAutomatedCompetitorRecommendations: async (id, report) => {
      assert.equal(report.channel_id, id);
      calls.push(`apply:${id}`);
      if (id === channelId) throw new Error('test automation failure');
      finish();
    }
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/competitors/cron-scan`, {
      method: 'POST',
      headers: { 'x-cron-secret': 'competitor-test-secret' }
    });
    assert.equal(response.status, 202);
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
