import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test from 'node:test';
import BrainMemory from '../models/BrainMemory.js';
import ChannelProfile from '../models/ChannelProfile.js';
import YouTubeCredential from '../models/YouTubeCredential.js';
import channelRoutes from './channelRoutes.js';

test('new channel profiles default to an enabled 16:00 IST schedule', () => {
  const profile = new ChannelProfile({
    channelId: `UC${'d'.repeat(22)}`,
    channelTitle: 'Default schedule test'
  });

  test('GET brain treats a legacy missing self-correction setting as enabled', async (t) => {
    const originalFindOne = BrainMemory.findOne;
    const channelId = `UC${'b'.repeat(22)}`;
    BrainMemory.findOne = () => ({
      lean: async () => ({ channelId, formatStates: {} })
    });
    t.after(() => { BrainMemory.findOne = originalFindOne; });

    const app = express();
    app.use('/api', channelRoutes);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/brain/${channelId}`);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.brain.selfCorrectionEnabled, true);
    } finally {
      server.close();
    }
  });
  assert.equal(profile.autoPublishEnabled, true);
  assert.equal(profile.publishTimeIst, '16:00');
  assert.equal(profile.lastAutoPublishedDateIst, '');
  assert.equal(profile.automation.omes.enabled, false);
  assert.equal(profile.automation.omes.frequency, 'daily');
  assert.equal(profile.automation.omes.publishTimeIst, '11:00');
  assert.equal(profile.automation.omes.lastOmesRunAt, null);
  assert.equal(profile.automation.omes.lastOptimizedVideoId, null);
  assert.equal(profile.automation.lastRun.status, 'idle');
  assert.equal(profile.validateSync(), undefined);
});

test('PATCH schedule validates channel IDs and updates only the targeted channel schedule', async (t) => {
  const originalFindOneAndUpdate = ChannelProfile.findOneAndUpdate;
  const channelId = `UC${'x'.repeat(22)}`;
  let updateCall;
  ChannelProfile.findOneAndUpdate = (filter, update, options) => {
    updateCall = { filter, update, options };
    return {
      lean: async () => ({
        channelId,
        autoPublishEnabled: false,
        publishTimeIst: '16:05',
        lastAutoPublishedDateIst: '',
        automation: { privacyStatus: 'private' }
      })
    };
  };
  t.after(() => { ChannelProfile.findOneAndUpdate = originalFindOneAndUpdate; });

  const app = express();
  app.use(express.json());
  app.use('/api', channelRoutes);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const apiUrl = `http://127.0.0.1:${server.address().port}/api`;
  try {
    const invalidId = await fetch(`${apiUrl}/channels/not-a-youtube-id/schedule`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ publishTimeIst: '16:00' })
    });
    assert.equal(invalidId.status, 400);

    const invalidTime = await fetch(`${apiUrl}/channels/${channelId}/schedule`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ publishTimeIst: '24:00' })
    });
    assert.equal(invalidTime.status, 400);

    const invalidEnabled = await fetch(`${apiUrl}/channels/${channelId}/schedule`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ autoPublishEnabled: 'true' })
    });
    assert.equal(invalidEnabled.status, 400);

    const extraScope = await fetch(`${apiUrl}/channels/${channelId}/schedule`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ autoPublishEnabled: true, channelId: `UC${'y'.repeat(22)}` })
    });
    assert.equal(extraScope.status, 400);
    assert.equal(updateCall, undefined);

    const response = await fetch(`${apiUrl}/channels/${channelId}/schedule`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ autoPublishEnabled: false, publishTimeIst: '16:05' })
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).profile.publishTimeIst, '16:05');
    assert.deepEqual(updateCall.filter, { channelId });
    assert.deepEqual(updateCall.update.$set, { autoPublishEnabled: false, publishTimeIst: '16:05' });
    assert.deepEqual(updateCall.options, { new: true, runValidators: true });
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('PUT profile persists the selected visibility only for its channel', async (t) => {
  const originalCredentialExists = YouTubeCredential.exists;
  const originalProfileExists = ChannelProfile.exists;
  const originalFindOneAndUpdate = ChannelProfile.findOneAndUpdate;
  const channelId = `UC${'p'.repeat(22)}`;
  let updateCall;
  YouTubeCredential.exists = async (filter) => filter.channelId === channelId;
  ChannelProfile.exists = async () => null;
  ChannelProfile.findOneAndUpdate = (filter, update, options) => {
    updateCall = { filter, update, options };
    return {
      lean: async () => ({
        channelId,
        channelTitle: 'Visibility test',
        automation: { privacyStatus: 'public', scheduleHourIST: 10, scheduleMinuteIST: 0 }
      })
    };
  };
  t.after(() => {
    YouTubeCredential.exists = originalCredentialExists;
    ChannelProfile.exists = originalProfileExists;
    ChannelProfile.findOneAndUpdate = originalFindOneAndUpdate;
  });

  const app = express();
  app.use(express.json());
  app.use('/api', channelRoutes);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/profile/${channelId}`;
    const invalid = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ automation: { privacyStatus: 'PUBLIC' } })
    });
    assert.equal(invalid.status, 400);
    assert.equal(updateCall, undefined);

    const response = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ automation: { privacyStatus: 'public' } })
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.profile.automation.privacyStatus, 'public');
    assert.deepEqual(updateCall.filter, { channelId });
    assert.equal(updateCall.update.$set['automation.privacyStatus'], 'public');
    assert.deepEqual(updateCall.options, { new: true, runValidators: true });
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('OMES settings require the cron secret and update only validated per-channel options', async (t) => {
  const originalFindOneAndUpdate = ChannelProfile.findOneAndUpdate;
  const previousSecret = process.env.CRON_SECRET;
  const channelId = `UC${'o'.repeat(22)}`;
  let updateCall;
  process.env.CRON_SECRET = 'omes-test-secret';
  ChannelProfile.findOneAndUpdate = (filter, update, options) => {
    updateCall = { filter, update, options };
    return {
      lean: async () => ({ channelId, automation: { omes: { enabled: true, frequency: 'alternate', publishTimeIst: '11:20' } } })
    };
  };
  t.after(() => {
    ChannelProfile.findOneAndUpdate = originalFindOneAndUpdate;
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
  });

  const app = express();
  app.use(express.json());
  app.use('/api', channelRoutes);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/channels/${channelId}/omes`;
    const unauthorized = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true })
    });
    assert.equal(unauthorized.status, 401);

    const invalid = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-cron-secret': 'omes-test-secret' },
      body: JSON.stringify({ frequency: 'weekly' })
    });
    assert.equal(invalid.status, 400);
    assert.equal(updateCall, undefined);

    const response = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-cron-secret': 'omes-test-secret' },
      body: JSON.stringify({ enabled: true, frequency: 'alternate', publishTimeIst: '11:20' })
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).profile.automation.omes.enabled, true);
    assert.deepEqual(updateCall.filter, { channelId });
    assert.deepEqual(updateCall.update.$set, {
      'automation.omes.enabled': true,
      'automation.omes.frequency': 'alternate',
      'automation.omes.publishTimeIst': '11:20'
    });
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('OMES session unlocks once, authorizes same-origin cookie requests, and blocks cross-origin use', async (t) => {
  const originalFindOneAndUpdate = ChannelProfile.findOneAndUpdate;
  const previousSecret = process.env.CRON_SECRET;
  const previousFrontendOrigin = process.env.FRONTEND_ORIGIN;
  const previousNodeEnv = process.env.NODE_ENV;
  const channelId = `UC${'p'.repeat(22)}`;
  let updateCall;
  process.env.CRON_SECRET = 'omes-session-test-secret';
  process.env.FRONTEND_ORIGIN = 'https://studio.example';
  process.env.NODE_ENV = 'production';
  ChannelProfile.findOneAndUpdate = (filter, update, options) => {
    updateCall = { filter, update, options };
    return {
      lean: async () => ({ channelId, automation: { omes: { enabled: true } } })
    };
  };
  t.after(() => {
    ChannelProfile.findOneAndUpdate = originalFindOneAndUpdate;
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
    if (previousFrontendOrigin === undefined) delete process.env.FRONTEND_ORIGIN;
    else process.env.FRONTEND_ORIGIN = previousFrontendOrigin;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  });

  const app = express();
  app.use(express.json());
  app.use('/api', channelRoutes);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}/api/channels`;
    const invalidUnlock = await fetch(`${baseUrl}/omes/session`, {
      method: 'POST',
      headers: { origin: 'https://studio.example', 'content-type': 'application/json' },
      body: JSON.stringify({ secret: 'wrong-secret' })
    });
    assert.equal(invalidUnlock.status, 401);

    const unlock = await fetch(`${baseUrl}/omes/session`, {
      method: 'POST',
      headers: { origin: 'https://studio.example', 'content-type': 'application/json' },
      body: JSON.stringify({ secret: 'omes-session-test-secret' })
    });
    assert.equal(unlock.status, 200);
    const setCookie = unlock.headers.get('set-cookie') || '';
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /Secure/i);
    assert.match(setCookie, /SameSite=Lax/i);
    const cookie = setCookie.split(';', 1)[0];

    const session = await fetch(`${baseUrl}/omes/session`, { headers: { cookie } });
    assert.deepEqual(await session.json(), { authenticated: true, expiresInSeconds: 30 * 24 * 60 * 60 });

    const unauthorized = await fetch(`${baseUrl}/${channelId}/omes`, {
      method: 'PUT',
      headers: {
        origin: 'https://untrusted.example',
        cookie,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ enabled: true })
    });
    assert.equal(unauthorized.status, 401);
    assert.equal(updateCall, undefined);

    const saved = await fetch(`${baseUrl}/${channelId}/omes`, {
      method: 'PUT',
      headers: {
        origin: 'https://studio.example',
        cookie,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ enabled: true })
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(updateCall.filter, { channelId });

    const locked = await fetch(`${baseUrl}/omes/session`, { method: 'DELETE' });
    assert.equal(locked.status, 204);
    assert.match(locked.headers.get('set-cookie') || '', /Max-Age=0/);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('manual OMES failures include the channel and reason in server logs', async (t) => {
  const originalFindOne = ChannelProfile.findOne;
  const originalConsoleError = console.error;
  const previousSecret = process.env.CRON_SECRET;
  const channelId = `UC${'e'.repeat(22)}`;
  const loggedErrors = [];
  process.env.CRON_SECRET = 'omes-run-test-secret';
  ChannelProfile.findOne = () => ({ lean: async () => null });
  console.error = (...args) => loggedErrors.push(args);
  t.after(() => {
    ChannelProfile.findOne = originalFindOne;
    console.error = originalConsoleError;
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
  });

  const app = express();
  app.use('/api', channelRoutes);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/channels/${channelId}/omes/run`, {
      method: 'POST',
      headers: { 'x-cron-secret': 'omes-run-test-secret' }
    });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error, `Channel profile not found for ${channelId}.`);
    assert.equal(loggedErrors.length, 1);
    assert.equal(loggedErrors[0][0], `Manual OMES run failed for channel ${channelId}:`);
    assert.equal(loggedErrors[0][1], `Channel profile not found for ${channelId}.`);
  } finally {
    server.close();
    await once(server, 'close');
  }
});
