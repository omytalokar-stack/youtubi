import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { once } from 'node:events';
import express from 'express';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import InstagramAccount from '../models/InstagramAccount.js';
import InstagramReel from '../models/InstagramReel.js';
import instagramRoutes from './instagramRoutes.js';

test('protects Instagram OMES with a frontend-scoped HttpOnly session', async (t) => {
  const originals = {
    cronSecret: process.env.CRON_SECRET,
    frontendOrigin: process.env.FRONTEND_ORIGIN,
    find: InstagramAccount.find
  };
  process.env.CRON_SECRET = 'test-instagram-omes-secret';
  process.env.FRONTEND_ORIGIN = 'http://127.0.0.1:5173';
  InstagramAccount.find = () => ({
    sort() { return this; },
    lean: async () => []
  });
  t.after(() => {
    if (originals.cronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originals.cronSecret;
    if (originals.frontendOrigin === undefined) delete process.env.FRONTEND_ORIGIN;
    else process.env.FRONTEND_ORIGIN = originals.frontendOrigin;
    InstagramAccount.find = originals.find;
  });

  const app = express();
  app.use(express.json());
  app.use('/api/instagram', instagramRoutes);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/instagram`;
  const origin = 'http://127.0.0.1:5173';

  const locked = await fetch(`${baseUrl}/accounts`);
  assert.equal(locked.status, 401);
  const lockedInsights = await fetch(`${baseUrl}/insights?accountId=test-account`);
  assert.equal(lockedInsights.status, 401);
  const lockedDelete = await fetch(`${baseUrl}/reels/0123456789abcdef01234567`, { method: 'DELETE' });
  assert.equal(lockedDelete.status, 401);

  const wrongSecret = await fetch(`${baseUrl}/session`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ secret: 'wrong-secret' })
  });
  assert.equal(wrongSecret.status, 401);

  const unlocked = await fetch(`${baseUrl}/session`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ secret: 'test-instagram-omes-secret' })
  });
  assert.equal(unlocked.status, 200);
  const cookie = unlocked.headers.get('set-cookie');
  assert.match(cookie, /Path=\/api\/instagram/);
  assert.match(cookie, /HttpOnly/);

  const accounts = await fetch(`${baseUrl}/accounts`, {
    headers: { origin, cookie: cookie.split(';')[0] }
  });
  assert.equal(accounts.status, 200);
  assert.deepEqual((await accounts.json()).accounts, []);
  const missingInsightsAccount = await fetch(`${baseUrl}/insights`, {
    headers: { origin, cookie: cookie.split(';')[0] }
  });
  assert.equal(missingInsightsAccount.status, 400);

  const lockedAgain = await fetch(`${baseUrl}/session`, { method: 'DELETE' });
  assert.equal(lockedAgain.status, 204);
  assert.match(lockedAgain.headers.get('set-cookie'), /Max-Age=0/);
});

test('resets the consumed scheduled slot only when the Instagram schedule changes', async (t) => {
  const originals = {
    cronSecret: process.env.CRON_SECRET,
    frontendOrigin: process.env.FRONTEND_ORIGIN,
    findOne: InstagramAccount.findOne,
    findOneAndUpdate: InstagramAccount.findOneAndUpdate
  };
  process.env.CRON_SECRET = 'test-instagram-omes-secret';
  process.env.FRONTEND_ORIGIN = 'http://127.0.0.1:5173';
  let scheduleTimesIst = ['15:50'];
  let enabled = true;
  let update;
  InstagramAccount.findOne = () => ({
    select() { return this; },
    lean: async () => ({ scheduleTimesIst, enabled })
  });
  InstagramAccount.findOneAndUpdate = (_filter, updateDocument) => {
    update = updateDocument;
    scheduleTimesIst = updateDocument.$set.scheduleTimesIst || scheduleTimesIst;
    enabled = updateDocument.$set.enabled ?? enabled;
    return {
      lean: async () => ({ instagramAccountId: 'test-account', scheduleTimesIst, enabled })
    };
  };
  t.after(() => {
    if (originals.cronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originals.cronSecret;
    if (originals.frontendOrigin === undefined) delete process.env.FRONTEND_ORIGIN;
    else process.env.FRONTEND_ORIGIN = originals.frontendOrigin;
    InstagramAccount.findOne = originals.findOne;
    InstagramAccount.findOneAndUpdate = originals.findOneAndUpdate;
  });

  const app = express();
  app.use(express.json());
  app.use('/api/instagram', instagramRoutes);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/instagram`;
  const origin = 'http://127.0.0.1:5173';
  const unlocked = await fetch(`${baseUrl}/session`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ secret: 'test-instagram-omes-secret' })
  });
  const cookie = unlocked.headers.get('set-cookie').split(';')[0];

  const changed = await fetch(`${baseUrl}/accounts/test-account`, {
    method: 'PATCH',
    headers: { origin, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ scheduleTimesIst: ['14:07'] })
  });
  assert.equal(changed.status, 200);
  assert.deepEqual(update.$unset, { lastScheduledDateIst: 1, lastScheduledTimeIst: 1 });

  const unchanged = await fetch(`${baseUrl}/accounts/test-account`, {
    method: 'PATCH',
    headers: { origin, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ scheduleTimesIst: ['14:07'] })
  });
  assert.equal(unchanged.status, 200);
  assert.equal(update.$unset, undefined);

  const disabled = await fetch(`${baseUrl}/accounts/test-account`, {
    method: 'PATCH',
    headers: { origin, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false })
  });
  assert.equal(disabled.status, 200);
  assert.equal(update.$unset, undefined);

  const reenabled = await fetch(`${baseUrl}/accounts/test-account`, {
    method: 'PATCH',
    headers: { origin, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true })
  });
  assert.equal(reenabled.status, 200);
  assert.deepEqual(update.$unset, { lastScheduledDateIst: 1, lastScheduledTimeIst: 1 });
});

test('serves staged Reel MP4 files with byte-range support', async (t) => {
  const originalFindOne = InstagramReel.findOne;
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'instagram-staged-route-'));
  const videoPath = path.join(tempDirectory, 'video.mp4');
  await fs.writeFile(videoPath, 'video');
  InstagramReel.findOne = () => ({
    select() { return this; },
    lean: async () => ({ videoPath, videoStorageId: null })
  });
  t.after(async () => {
    InstagramReel.findOne = originalFindOne;
    await fs.rm(tempDirectory, { recursive: true, force: true });
  });

  const app = express();
  app.use('/api/instagram', instagramRoutes);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/instagram/staged/0123456789abcdef01234567`;

  const partial = await fetch(url, { headers: { range: 'bytes=1-3' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('accept-ranges'), 'bytes');
  assert.equal(partial.headers.get('content-range'), 'bytes 1-3/5');
  assert.equal(await partial.text(), 'ide');

  const invalidRange = await fetch(url, { headers: { range: 'bytes=5-6' } });
  assert.equal(invalidRange.status, 416);
  assert.equal(invalidRange.headers.get('content-range'), 'bytes */5');
});
