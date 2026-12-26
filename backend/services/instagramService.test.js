import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { Readable, Writable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import mongoose from 'mongoose';
import InstagramAccount from '../models/InstagramAccount.js';
import InstagramReel from '../models/InstagramReel.js';
import { encryptToken } from './cryptoService.js';
import {
  connectInstagramAccount, createInstagramAuthorizationUrl, deleteInstagramReel, getInstagramInsights, istSchedule,
  getStagedVideoSource, optimizeAndPublishInstagramReel, processInstagramStagedReels,
  publishInstagramReel, publishNextInstagramReel, runInstagramScheduledTrigger,
  sanitizeInstagramAccount, stageInstagramReel, STAGING_DIRECTORY
} from './instagramService.js';

const execFileAsync = promisify(execFile);

function fakeQuery(value) {
  return {
    select() { return this; },
    sort() { return this; },
    lean: async () => value
  };
}

test('discovers Instagram accounts through either Page field and falls back to the Page endpoint', async (t) => {
  const environment = [
    'INSTAGRAM_APP_ID',
    'INSTAGRAM_APP_SECRET',
    'INSTAGRAM_REDIRECT_URI',
    'OAUTH_STATE_SECRET',
    'TOKEN_ENCRYPTION_KEY'
  ];
  const originalEnvironment = Object.fromEntries(environment.map((key) => [key, process.env[key]]));
  const originalFindOneAndUpdate = InstagramAccount.findOneAndUpdate;
  for (const [key, value] of Object.entries({
    INSTAGRAM_APP_ID: 'test-app-id',
    INSTAGRAM_APP_SECRET: 'test-app-secret',
    INSTAGRAM_REDIRECT_URI: 'https://api.example.test/api/instagram/oauth/callback',
    OAUTH_STATE_SECRET: 'test-oauth-state-secret',
    TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('hex')
  })) process.env[key] = value;
  const savedAccounts = [];
  InstagramAccount.findOneAndUpdate = async (filter, update) => {
    savedAccounts.push({ filter, update });
  };
  t.after(() => {
    InstagramAccount.findOneAndUpdate = originalFindOneAndUpdate;
    for (const key of environment) {
      if (originalEnvironment[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnvironment[key];
    }
  });

  const authorizationUrl = new URL(createInstagramAuthorizationUrl());
  assert.deepEqual(authorizationUrl.searchParams.get('scope').split(','), [
    'pages_show_list',
    'pages_read_engagement',
    'instagram_basic',
    'instagram_content_publish',
    'business_management'
  ]);

  const requests = [];
  const fetchImpl = async (url) => {
    const parsedUrl = new URL(url);
    requests.push(parsedUrl);
    let result;
    if (parsedUrl.pathname.endsWith('/oauth/access_token')) {
      result = parsedUrl.searchParams.has('grant_type')
        ? { access_token: 'long-lived-user-token' }
        : { access_token: 'short-lived-user-token' };
    } else if (parsedUrl.pathname.endsWith('/me/accounts')) {
      result = {
        data: [
          {
            id: 'business-page',
            name: 'Business Page',
            access_token: 'business-page-token',
            instagram_business_account: { id: 'business-instagram', username: 'business_user' }
          },
          {
            id: 'connected-page',
            name: 'Connected Page',
            access_token: 'connected-page-token',
            connected_instagram_account: { id: 'connected-instagram', username: 'creator_user' }
          },
          { id: 'fallback-page', name: 'Fallback Page', access_token: 'fallback-page-token' }
        ]
      };
    } else {
      result = {
        instagram_business_account: { id: 'fallback-instagram', username: 'fallback_user' }
      };
    }
    return { ok: true, status: 200, json: async () => result };
  };

  const accounts = await connectInstagramAccount('test-oauth-code', { fetchImpl });

  assert.deepEqual(accounts, [
    { instagramAccountId: 'business-instagram', username: 'business_user' },
    { instagramAccountId: 'connected-instagram', username: 'creator_user' },
    { instagramAccountId: 'fallback-instagram', username: 'fallback_user' }
  ]);
  assert.deepEqual(savedAccounts.map(({ filter }) => filter.instagramAccountId), [
    'business-instagram',
    'connected-instagram',
    'fallback-instagram'
  ]);
  const pageListRequest = requests.find((url) => url.pathname.endsWith('/me/accounts'));
  assert.equal(
    pageListRequest.searchParams.get('fields'),
    'id,name,access_token,instagram_business_account{id,username,profile_picture_url},connected_instagram_account{id,username}'
  );
  const fallbackRequest = requests.find((url) => url.pathname.endsWith('/fallback-page'));
  assert.equal(fallbackRequest.searchParams.get('fields'), 'instagram_business_account,connected_instagram_account');
  assert.equal(fallbackRequest.searchParams.get('access_token'), 'fallback-page-token');
});

test('stages an MP4 upload quickly and prepares it in the background', async (t) => {
  const originalExists = InstagramAccount.exists;
  const originalFindOne = InstagramAccount.findOne;
  const originalCreate = InstagramReel.create;
  const originalFindOneAndUpdate = InstagramReel.findOneAndUpdate;
  const originalUpdateOne = InstagramReel.updateOne;
  const oldPublicApiUrl = process.env.PUBLIC_API_URL;
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'instagram-upload-'));
  const sourcePath = path.join(tempDirectory, 'input.mp4');
  await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'color=c=black:s=368x368:r=30:d=3',
    '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=44100:duration=3',
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', sourcePath
  ], { timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
  const ffprobePath = process.env.FFPROBE_PATH ||
    (process.env.FFMPEG_PATH
      ? path.join(path.dirname(process.env.FFMPEG_PATH), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')
      : 'ffprobe');
  process.env.PUBLIC_API_URL = 'https://api.example.test';
  const storedFiles = new Map();
  const videoBucket = {
    openUploadStreamWithId(id) {
      const chunks = [];
      return new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(Buffer.from(chunk));
          callback();
        },
        final(callback) {
          storedFiles.set(String(id), Buffer.concat(chunks));
          callback();
        }
      });
    },
    find(filter) {
      const stored = storedFiles.get(String(filter._id));
      return { next: async () => stored ? { _id: filter._id, length: stored.length } : null };
    },
    openDownloadStream(id) {
      const stored = storedFiles.get(String(id));
      if (!stored) throw new Error('Missing GridFS fixture');
      return Readable.from([stored]);
    },
    async delete(id) {
      storedFiles.delete(String(id));
    }
  };
  InstagramAccount.exists = async () => true;
  InstagramAccount.findOne = () => fakeQuery({ _id: new mongoose.Types.ObjectId() });
  let created;
  let processingFilter;
  InstagramReel.create = async (input) => {
    created = new InstagramReel(input);
    await created.validate();
    return created;
  };
  InstagramReel.findOneAndUpdate = (filter) => {
    processingFilter = filter;
    return { lean: async () => created.toObject() };
  };
  InstagramReel.updateOne = async (_filter, update) => {
    Object.assign(created, update.$set);
    if (update.$unset?.sourceStorageId) created.sourceStorageId = undefined;
  };
  t.after(async () => {
    InstagramAccount.exists = originalExists;
    InstagramAccount.findOne = originalFindOne;
    InstagramReel.create = originalCreate;
    InstagramReel.findOneAndUpdate = originalFindOneAndUpdate;
    InstagramReel.updateOne = originalUpdateOne;
    if (oldPublicApiUrl === undefined) delete process.env.PUBLIC_API_URL;
    else process.env.PUBLIC_API_URL = oldPublicApiUrl;
    if (created?.videoPath) await fs.rm(created.videoPath, { force: true });
    await fs.rm(tempDirectory, { recursive: true, force: true });
  });

  const reel = await stageInstagramReel({
    accountId: 'ig-account-id',
    fileStream: createReadStream(sourcePath),
    filename: 'raw devotional reel.mp4'
  }, { createVideoBucket: () => videoBucket, startProcessing: false });
  assert.equal(reel.status, 'processing');
  assert.ok(created.sourceStorageId instanceof mongoose.Types.ObjectId);
  assert.equal(created.videoPath, '');

  await processInstagramStagedReels({ createVideoBucket: () => videoBucket });
  assert.deepEqual(processingFilter.$or[0], {
    status: 'processing',
    processingStartedAt: null
  });
  const preparedPath = path.join(tempDirectory, 'prepared.mp4');
  await fs.writeFile(preparedPath, storedFiles.get(String(created.videoStorageId)));
  const { stdout } = await execFileAsync(ffprobePath, [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,codec_name,width,height,pix_fmt,avg_frame_rate,bit_rate,sample_rate,channels',
    '-of', 'json',
    preparedPath
  ], { timeout: 30000, maxBuffer: 1024 * 1024 });
  const streams = JSON.parse(stdout).streams;
  const videoStream = streams.find((stream) => stream.codec_type === 'video');
  const audioStream = streams.find((stream) => stream.codec_type === 'audio');

  assert.equal(created.status, 'staged');
  assert.match(String(created._id), /^[\da-f]{24}$/i);
  assert.equal(created.filename, 'raw_devotional_reel.mp4');
  assert.match(created.videoUrl, /^https:\/\/api\.example\.test\/api\/instagram\/staged\//);
  assert.equal(new URL(created.videoUrl).pathname.endsWith(`/${created._id}`), true);
  assert.equal(created.videoPath, path.resolve('staged-reels', `${reel._id}.mp4`));
  assert.ok(created.videoStorageId instanceof mongoose.Types.ObjectId);
  assert.equal(created.sourceStorageId, undefined);
  assert.equal(storedFiles.has(String(reel.sourceStorageId)), false);
  assert.equal(videoStream.codec_name, 'h264');
  assert.equal(videoStream.width, 720);
  assert.equal(videoStream.height, 1280);
  assert.equal(videoStream.pix_fmt, 'yuv420p');
  assert.equal(videoStream.avg_frame_rate, '30/1');
  assert.equal(audioStream.codec_name, 'aac');
  assert.equal(audioStream.sample_rate, '48000');
  assert.ok(Number(audioStream.bit_rate) <= 128000);
  assert.equal('caption' in created, false);
  assert.equal('title' in created, false);
  assert.ok((await fs.stat(preparedPath)).size > 0);
});

test('reads a GridFS-backed staged Reel when its local Render file is missing', async (t) => {
  const originalFindOne = InstagramReel.findOne;
  const storageId = new mongoose.Types.ObjectId();
  const bytes = Buffer.from('video');
  const videoBucket = {
    find(filter) {
      assert.equal(String(filter._id), String(storageId));
      return { next: async () => ({ _id: storageId, length: bytes.length }) };
    },

    openDownloadStream(id, options) {
      assert.equal(String(id), String(storageId));
      return Readable.from([bytes.subarray(options.start, options.end)]);
    }
  };
  InstagramReel.findOne = () => fakeQuery({
    videoPath: path.join(os.tmpdir(), `missing-reel-${storageId}.mp4`),
    videoStorageId: storageId
  });
  t.after(() => {
    InstagramReel.findOne = originalFindOne;
  });

  const source = await getStagedVideoSource(String(storageId), { createVideoBucket: () => videoBucket });
  const chunks = [];
  for await (const chunk of source.createReadStream(1, 3)) chunks.push(chunk);

  assert.equal(source.size, bytes.length);
  assert.equal(Buffer.concat(chunks).toString(), 'ide');
});

test('marks a legacy staged upload failed when neither local nor GridFS media exists', async (t) => {
  const originalFindOneAndUpdate = InstagramReel.findOneAndUpdate;
  const originalFindById = InstagramAccount.findById;
  const missingPath = path.join(os.tmpdir(), `missing-legacy-reel-${Date.now()}.mp4`);
  const reel = {
    _id: 'legacy-reel',
    accountId: 'account-id',
    videoPath: missingPath,
    videoStorageId: null,
    videoMetadata: { sourceType: 'upload' },
    status: 'optimizing',
    async save() {}
  };
  InstagramReel.findOneAndUpdate = async () => reel;
  InstagramAccount.findById = async () => ({ _id: 'account-id' });
  t.after(() => {
    InstagramReel.findOneAndUpdate = originalFindOneAndUpdate;
    InstagramAccount.findById = originalFindById;
  });

  await assert.rejects(
    optimizeAndPublishInstagramReel('legacy-reel', {
      generatePackage: async () => assert.fail('Must not generate a package for a missing upload')
    }),
    /Staged Reel file is missing after a service restart/
  );
  assert.equal(reel.status, 'failed');
  assert.match(reel.error, /Restage the video before publishing/);
});

test('selects the oldest staged Reel for an enabled Instagram IST schedule slot', async (t) => {
  const originals = {
    accountFind: InstagramAccount.find,
    accountClaim: InstagramAccount.findOneAndUpdate,
    accountUpdate: InstagramAccount.updateOne,
    reelFind: InstagramReel.findOne
  };
  const now = new Date('2026-12-05T05:30:00.000Z');
  const schedule = istSchedule(now);
  let publishId = '';
  const accountUpdates = [];
  InstagramAccount.find = () => fakeQuery([{ _id: 'account-id', enabled: true, scheduleTimesIst: [schedule.time] }]);
  InstagramAccount.findOneAndUpdate = async () => ({ _id: 'account-id' });
  InstagramAccount.updateOne = async (filter, update) => accountUpdates.push({ filter, update });
  InstagramReel.findOne = () => ({
    sort() { return this; },
    select() { return this; },
    lean: async () => ({ _id: 'oldest-reel' })
  });
  t.after(() => {
    InstagramAccount.find = originals.accountFind;
    InstagramAccount.findOneAndUpdate = originals.accountClaim;
    InstagramAccount.updateOne = originals.accountUpdate;
    InstagramReel.findOne = originals.reelFind;
  });

  await runInstagramScheduledTrigger({
    now,
    publish: async (reelId) => { publishId = reelId; return { published: true }; }
  });

  assert.equal(publishId, 'oldest-reel');
  const completion = accountUpdates.find(({ update }) => update.$set?.lastScheduledDateIst)?.update;
  assert.deepEqual(completion.$set, {
    lastScheduledDateIst: schedule.date,
    lastScheduledTimeIst: schedule.time
  });
  const release = accountUpdates.find(({ update }) => update.$unset)?.update;
  assert.deepEqual(release.$unset, { schedulerLeaseExpiresAt: 1, schedulerLeaseToken: 1 });
});

test('skips missing legacy uploads and schedules the next publishable Reel', async (t) => {
  const originals = {
    accountFind: InstagramAccount.find,
    accountClaim: InstagramAccount.findOneAndUpdate,
    accountUpdate: InstagramAccount.updateOne,
    reelFind: InstagramReel.findOne,
    reelUpdate: InstagramReel.findOneAndUpdate
  };
  const now = new Date('2026-12-05T05:30:00.000Z');
  const schedule = istSchedule(now);
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'instagram-scheduled-'));
  const validVideoPath = path.join(tempDirectory, 'valid.mp4');
  await fs.writeFile(validVideoPath, 'video');
  const stagedReels = [
    {
      _id: 'missing-legacy-reel',
      videoPath: path.join(tempDirectory, 'missing.mp4'),
      videoStorageId: null,
      videoMetadata: { sourceType: 'upload' }
    },
    {
      _id: 'next-valid-reel',
      videoPath: validVideoPath,
      videoStorageId: null,
      videoMetadata: { sourceType: 'upload' }
    }
  ];
  let publishedId = '';
  let failedReelUpdate;
  InstagramAccount.find = () => fakeQuery([{ _id: 'account-id', enabled: true, scheduleTimesIst: [schedule.time] }]);
  InstagramAccount.findOneAndUpdate = async () => ({ _id: 'account-id' });
  InstagramAccount.updateOne = async () => {};
  InstagramReel.findOne = () => ({
    sort() { return this; },
    select() { return this; },
    lean: async () => stagedReels.shift() || null
  });
  InstagramReel.findOneAndUpdate = async (filter, update) => {
    failedReelUpdate = { filter, update };
    return { _id: filter._id };
  };
  t.after(async () => {
    InstagramAccount.find = originals.accountFind;
    InstagramAccount.findOneAndUpdate = originals.accountClaim;
    InstagramAccount.updateOne = originals.accountUpdate;
    InstagramReel.findOne = originals.reelFind;
    InstagramReel.findOneAndUpdate = originals.reelUpdate;
    await fs.rm(tempDirectory, { recursive: true, force: true });
  });

  await runInstagramScheduledTrigger({
    now,
    publish: async (reelId) => { publishedId = reelId; return { published: true }; }
  });

  assert.equal(failedReelUpdate.filter._id, 'missing-legacy-reel');
  assert.equal(failedReelUpdate.update.$set.status, 'failed');
  assert.match(failedReelUpdate.update.$set.error, /Restage the video before publishing/);
  assert.equal(publishedId, 'next-valid-reel');
});

test('isolates per-account IST catch-up, stale leases, and scheduled failures', async (t) => {
  const originals = {
    accountFind: InstagramAccount.find,
    accountClaim: InstagramAccount.findOneAndUpdate,
    accountUpdate: InstagramAccount.updateOne,
    reelFind: InstagramReel.findOne
  };
  const now = new Date('2026-12-05T05:30:00.000Z');
  const schedule = istSchedule(now);
  const staleLease = new Date(now.getTime() - 31 * 60 * 1000);
  const accounts = [
    {
      _id: 'failed-account',
      instagramAccountId: 'ig-failed',
      autoPostEnabled: true,
      publishTimeIst: '10:00',
      lastAutoPostDate: '',
      schedulerLeaseExpiresAt: staleLease
    },
    {
      _id: 'success-account',
      instagramAccountId: 'ig-success',
      autoPostEnabled: true,
      publishTimeIst: '10:30',
      lastAutoPostDate: '2026-12-04',
      schedulerLeaseExpiresAt: staleLease
    },
    {
      _id: 'future-account',
      instagramAccountId: 'ig-future',
      autoPostEnabled: true,
      publishTimeIst: '11:01',
      lastAutoPostDate: ''
    },
    {
      _id: 'already-posted',
      instagramAccountId: 'ig-done',
      autoPostEnabled: true,
      publishTimeIst: '09:00',
      lastAutoPostDate: schedule.date
    }
  ];
  const claims = [];
  const updates = new Map();
  const published = [];
  InstagramAccount.find = () => fakeQuery(accounts);
  InstagramAccount.findOneAndUpdate = async (filter, update) => {
    claims.push({ filter, update });
    return { _id: filter._id };
  };
  InstagramAccount.updateOne = async (filter, update) => {
    if (update.$set?.lastPostStatus || update.$set?.lastScheduledDateIst) {
      updates.set(filter._id, update);
    }
  };
  InstagramReel.findOne = (filter) => ({
    sort() { return this; },
    select() { return this; },
    lean: async () => ({
      _id: `reel-${filter.accountId}`,
      videoMetadata: { sourceType: 'remote-url' }
    })
  });
  t.after(() => {
    InstagramAccount.find = originals.accountFind;
    InstagramAccount.findOneAndUpdate = originals.accountClaim;
    InstagramAccount.updateOne = originals.accountUpdate;
    InstagramReel.findOne = originals.reelFind;
  });

  const result = await runInstagramScheduledTrigger({
    now,
    publish: async (reelId) => {
      published.push(reelId);
      if (reelId === 'reel-failed-account') throw new Error('Account token rejected.');
      return { published: true };
    }
  });

  assert.deepEqual(claims.map(({ filter }) => filter._id), ['failed-account', 'success-account']);
  assert.ok(claims.every(({ filter }) =>
    filter.$or.some((clause) => clause.schedulerLeaseExpiresAt?.$lte?.getTime() === now.getTime())));
  assert.ok(claims.every(({ update }) =>
    update.$set.schedulerLeaseExpiresAt.getTime() === now.getTime() + 30 * 60 * 1000));
  assert.deepEqual(published, ['reel-failed-account', 'reel-success-account']);
  assert.equal(updates.get('failed-account').$set.lastPostStatus, 'failed');
  assert.equal(updates.get('failed-account').$set.lastPostError, 'Account token rejected.');
  assert.equal(updates.get('failed-account').$set.lastAutoPostDate, schedule.date);
  assert.equal(updates.get('success-account').$set.lastPostStatus, 'published');
  assert.equal(updates.get('success-account').$set.lastAutoPostDate, schedule.date);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].accountId, 'ig-success');
});

test('manual publishes acquire and release the account lease before selecting a Reel', async (t) => {
  const originals = {
    accountClaim: InstagramAccount.findOneAndUpdate,
    accountUpdate: InstagramAccount.updateOne,
    reelFind: InstagramReel.findOne,
    reelFindById: InstagramReel.findById
  };
  const updates = [];
  let claimFilter;
  let claimUpdate;
  let queryReels = false;
  InstagramAccount.findOneAndUpdate = async (filter, update) => {
    claimFilter = filter;
    claimUpdate = update;
    return { _id: filter._id };
  };
  InstagramAccount.updateOne = async (filter, update) => updates.push({ filter, update });
  InstagramReel.findOne = () => {
    queryReels = true;
    return fakeQuery(null);
  };
  InstagramReel.findById = () => fakeQuery({ accountId: 'target-account' });
  t.after(() => {
    InstagramAccount.findOneAndUpdate = originals.accountClaim;
    InstagramAccount.updateOne = originals.accountUpdate;
    InstagramReel.findOne = originals.reelFind;
    InstagramReel.findById = originals.reelFindById;
  });

  await assert.rejects(publishNextInstagramReel('target-account'), (error) => error.status === 409);
  assert.equal(claimFilter._id, 'target-account');
  assert.ok(claimFilter.$or.some((clause) =>
    clause.schedulerLeaseExpiresAt?.$lte instanceof Date));
  assert.equal(claimUpdate.$set.schedulerLeaseToken.length > 0, true);
  assert.equal(queryReels, true);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].filter.schedulerLeaseToken, claimUpdate.$set.schedulerLeaseToken);
  assert.deepEqual(updates[0].update.$unset, { schedulerLeaseExpiresAt: 1, schedulerLeaseToken: 1 });

  InstagramAccount.findOneAndUpdate = async () => null;
  await assert.rejects(publishInstagramReel('reel-id'), (error) => error.status === 409);
  assert.equal(claimFilter._id, 'target-account');
  assert.equal(updates.length, 1);
});

test('uses only each staged Reel account caption context and encrypted Instagram token', async (t) => {
  const originals = {
    reelClaim: InstagramReel.findOneAndUpdate,
    accountFind: InstagramAccount.findById,
    encryptionKey: process.env.TOKEN_ENCRYPTION_KEY
  };
  process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('hex');
  const fixtureAccounts = [
    { _id: 'db-account-a', instagramAccountId: 'ig-account-a', niche: 'devotional A', token: 'token-a' },
    { _id: 'db-account-b', instagramAccountId: 'ig-account-b', niche: 'studio B', token: 'token-b' }
  ].map((account) => {
    const encrypted = encryptToken(account.token);
    return {
      ...account,
      accessToken: {
        ciphertext: encrypted.refreshToken,
        iv: encrypted.iv,
        authTag: encrypted.authTag
      }
    };
  });
  const fixtureReels = fixtureAccounts.map((account, index) => ({
    _id: `reel-${index}`,
    accountId: account._id,
    videoPath: '',
    videoStorageId: null,
    videoUrl: `https://api.example.test/reel-${index}.mp4`,
    filename: `reel-${index}.mp4`,
    status: 'optimizing',
    async save() {}
  }));
  InstagramReel.findOneAndUpdate = async ({ _id }) => fixtureReels.find((reel) => reel._id === _id);
  InstagramAccount.findById = async (id) => fixtureAccounts.find((account) => account._id === id);
  t.after(() => {
    InstagramReel.findOneAndUpdate = originals.reelClaim;
    InstagramAccount.findById = originals.accountFind;
    if (originals.encryptionKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = originals.encryptionKey;
  });

  const graphRequests = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const token = init.method === 'GET'
      ? parsed.searchParams.get('access_token')
      : new URLSearchParams(init.body).get('access_token');
    graphRequests.push({ parsed, token });
    const account = fixtureAccounts.find((item) => item.token === token);
    const result = parsed.pathname.endsWith('/media_publish')
      ? { id: `published-${account.instagramAccountId}` }
      : parsed.pathname.endsWith('/media')
        ? { id: `container-${account.instagramAccountId}` }
        : parsed.pathname.endsWith(`/container-${account?.instagramAccountId}`)
          ? { status_code: 'FINISHED' }
          : { permalink: `https://instagram.test/${account?.instagramAccountId}` };
    return { ok: true, status: 200, json: async () => result };
  };

  for (let index = 0; index < fixtureReels.length; index += 1) {
    const expectedAccount = fixtureAccounts[index];
    const result = await optimizeAndPublishInstagramReel(fixtureReels[index]._id, {
      generatePackage: async ({ account }) => {
        assert.equal(account.niche, expectedAccount.niche);
        return { caption: account.niche };
      },
      fetchImpl,
      sleep: async () => {},
      maxPollAttempts: 1
    });
    assert.equal(result.reel.algorithmPackage.caption, expectedAccount.niche);
  }

  assert.equal(graphRequests.length, 8);
  for (const account of fixtureAccounts) {
    const requests = graphRequests.filter(({ token }) => token === account.token);
    assert.equal(requests.length, 4);
    assert.ok(requests.every(({ parsed }) =>
      parsed.pathname.includes(account.instagramAccountId) ||
      parsed.pathname.includes(`container-${account.instagramAccountId}`)));
  }
});

test('does not expose Instagram tokens in account API representations', () => {
  const safe = sanitizeInstagramAccount({
    instagramAccountId: 'ig-account-id',
    username: 'creator',
    accessToken: { ciphertext: 'secret-ciphertext', iv: 'secret-iv', authTag: 'secret-tag' },
    pageId: 'facebook-page',
    schedulerLeaseExpiresAt: new Date()
  });
  assert.equal(safe.igAccountId, 'ig-account-id');
  assert.equal(safe.username, 'creator');
  assert.equal('accessToken' in safe, false);
  assert.equal('pageId' in safe, false);
  assert.equal('schedulerLeaseExpiresAt' in safe, false);
  assert.equal('schedulerLeaseToken' in safe, false);
});

test('optimizes and publishes through a FINISHED Graph container, then removes the staged file', async (t) => {
  const originalFindOneAndUpdate = InstagramReel.findOneAndUpdate;
  const originalFindById = InstagramAccount.findById;
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'instagram-omes-'));
  const videoPath = path.join(tempDirectory, 'staged.mp4');
  await fs.writeFile(videoPath, 'video');
  process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('hex');
  const encrypted = encryptToken('test-page-access-token');
  const reel = {
    _id: 'reel-id',
    accountId: 'account-id',
    videoPath,
    videoUrl: 'https://api.example.test/api/instagram/staged/reel-id',
    filename: 'raw-video.mp4',
    status: 'optimizing',
    async save() {}
  };
  const account = {
    instagramAccountId: 'instagram-user-id',
    accessToken: { ciphertext: encrypted.refreshToken, iv: encrypted.iv, authTag: encrypted.authTag }
  };
  InstagramReel.findOneAndUpdate = async () => reel;
  InstagramAccount.findById = async () => account;
  t.after(async () => {
    InstagramReel.findOneAndUpdate = originalFindOneAndUpdate;
    InstagramAccount.findById = originalFindById;
    await fs.rm(tempDirectory, { recursive: true, force: true });
  });
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    const parsedUrl = new URL(url);
    requests.push({ url: parsedUrl, init });
    const result = parsedUrl.pathname.endsWith('/media_publish')
      ? { id: 'published-media-id' }
      : parsedUrl.pathname.endsWith('/media')
        ? { id: 'container-id' }
        : parsedUrl.pathname.endsWith('/container-id')
          ? { status_code: 'FINISHED' }
          : { permalink: 'https://www.instagram.com/reel/example/' };
    return { ok: true, status: 200, json: async () => result };
  };
  const algorithmPackage = {
    hook: 'A thoughtful opening hook',
    caption: 'Hook\\n\\nCaption\\n\\n#bhakti #culture #devotion #india #story #faith\\n\\nFooter',
    hashtags: ['bhakti', 'culture', 'devotion', 'india', 'story', 'faith'],
    altText: 'A devotional story in a vertical video.',
    firstComment: 'What did you take away from this?',
    bestPostingWindow: '7–9 PM IST'
  };

  const result = await optimizeAndPublishInstagramReel('reel-id', {
    generatePackage: async () => algorithmPackage,
    fetchImpl,
    sleep: async () => {},
    maxPollAttempts: 2
  });

  assert.equal(result.publishedUrl, 'https://www.instagram.com/reel/example/');
  assert.equal(reel.status, 'published');
  assert.equal(reel.algorithmPackage, algorithmPackage);
  assert.equal(reel.videoPath, '');
  await assert.rejects(fs.access(videoPath));
  assert.equal(requests.length, 4);
  assert.match(requests[0].url.pathname, /instagram-user-id\/media$/);
  assert.equal(requests[0].init.body.get('media_type'), 'REELS');
  assert.equal(requests[0].init.body.get('video_url'), 'https://api.example.test/api/instagram/staged/reel-id');
  assert.equal(requests[1].url.searchParams.get('fields'), 'status_code,status');
  assert.match(requests[2].url.pathname, /instagram-user-id\/media_publish$/);
  assert.equal(requests[2].init.body.get('creation_id'), 'container-id');
});

test('includes Meta container rejection details when Reel processing fails', async (t) => {
  const originalFindOneAndUpdate = InstagramReel.findOneAndUpdate;
  const originalFindById = InstagramAccount.findById;
  const originalEncryptionKey = process.env.TOKEN_ENCRYPTION_KEY;
  process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('hex');
  const encrypted = encryptToken('test-page-access-token');
  const reel = {
    _id: 'reel-id',
    accountId: 'account-id',
    videoPath: '',
    videoUrl: 'https://api.example.test/api/instagram/staged/reel-id',
    filename: 'raw-video.mp4',
    status: 'optimizing',
    async save() {}
  };
  InstagramReel.findOneAndUpdate = async () => reel;
  InstagramAccount.findById = async () => ({
    instagramAccountId: 'instagram-user-id',
    accessToken: { ciphertext: encrypted.refreshToken, iv: encrypted.iv, authTag: encrypted.authTag }
  });
  t.after(() => {
    InstagramReel.findOneAndUpdate = originalFindOneAndUpdate;
    InstagramAccount.findById = originalFindById;
    if (originalEncryptionKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = originalEncryptionKey;
  });

  const requests = [];
  const fetchImpl = async (url) => {
    const parsedUrl = new URL(url);
    requests.push(parsedUrl);
    const result = parsedUrl.pathname.endsWith('/media')
      ? { id: 'container-id' }
      : {
          status_code: 'ERROR',
          status: 'ERROR',
          error_message: 'Video duration exceeds the allowed limit.'
        };
    return { ok: true, status: 200, json: async () => result };
  };

  await assert.rejects(
    optimizeAndPublishInstagramReel('reel-id', {
      generatePackage: async () => ({ caption: 'Test caption' }),
      fetchImpl,
      sleep: async () => {},
      maxPollAttempts: 1
    }),
    (error) => {
      assert.equal(
        error.message,
        'Instagram Reel container processing ended with ERROR (status: ERROR; error: Video duration exceeds the allowed limit.).'
      );
      return true;
    }
  );

  assert.equal(reel.status, 'failed');
  assert.equal(reel.error, 'Instagram Reel container processing ended with ERROR (status: ERROR; error: Video duration exceeds the allowed limit.).');
  assert.equal(requests[1].searchParams.get('fields'), 'status_code,status');
});

test('deletes only staged or failed Reels and removes their local and GridFS media', async (t) => {
  const originalFindOneAndDelete = InstagramReel.findOneAndDelete;
  await fs.mkdir(STAGING_DIRECTORY, { recursive: true });
  const tempDirectory = await fs.mkdtemp(path.join(STAGING_DIRECTORY, 'delete-test-'));
  const videoPath = path.join(tempDirectory, 'staged.mp4');
  await fs.writeFile(videoPath, 'video');
  let filter;
  let gridFsDeleted = false;
  InstagramReel.findOneAndDelete = (query) => {
    filter = query;
    return { select: async () => ({ videoPath, videoStorageId: 'gridfs-id' }) };
  };
  t.after(async () => {
    InstagramReel.findOneAndDelete = originalFindOneAndDelete;
    await fs.rm(tempDirectory, { recursive: true, force: true });
  });

  const deleted = await deleteInstagramReel('0123456789abcdef01234567', {
    createVideoBucket: () => ({
      find: () => ({ next: async () => ({ _id: 'gridfs-id' }) }),
      delete: async () => { gridFsDeleted = true; }
    })
  });

  assert.equal(deleted, true);
  assert.deepEqual(filter, {
    _id: '0123456789abcdef01234567',
    status: { $in: ['staged', 'failed'] }
  });
  assert.equal(gridFsDeleted, true);
  await assert.rejects(fs.access(videoPath));

  InstagramReel.findOneAndDelete = () => ({ select: async () => null });
  assert.equal(await deleteInstagramReel('0123456789abcdef01234567'), false);
});

test('loads live Instagram follower and published-Reel insights with the saved account token', async (t) => {
  const originals = {
    accountFindOne: InstagramAccount.findOne,
    reelFind: InstagramReel.find,
    encryptionKey: process.env.TOKEN_ENCRYPTION_KEY
  };
  process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('hex');
  const encrypted = encryptToken('test-page-access-token');
  const reelId = 'published-reel-id';
  InstagramAccount.findOne = async () => ({
    _id: 'account-id',
    accessToken: { ciphertext: encrypted.refreshToken, iv: encrypted.iv, authTag: encrypted.authTag }
  });
  InstagramReel.find = () => ({
    select() { return this; },
    sort() { return this; },
    limit() { return this; },
    lean: async () => [{
      _id: reelId,
      publishedUrl: 'https://www.instagram.com/reel/example/',
      publishedAt: new Date('2026-12-01T10:00:00.000Z'),
      algorithmPackage: { caption: 'Published caption' }
    }]
  });
  t.after(() => {
    InstagramAccount.findOne = originals.accountFindOne;
    InstagramReel.find = originals.reelFind;
    if (originals.encryptionKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = originals.encryptionKey;
  });

  const requests = [];
  const fetchImpl = async (url) => {
    const parsedUrl = new URL(url);
    requests.push(parsedUrl);
    let result;
    if (parsedUrl.pathname.endsWith('/instagram-user-id')) {
      result = { followers_count: 321 };
    } else if (parsedUrl.pathname.endsWith('/instagram-user-id/insights')) {
      result = { data: [{ values: [{ value: 4 }, { value: 3 }] }] };
    } else if (parsedUrl.pathname.endsWith('/instagram-user-id/media')) {
      result = {
        data: [{
          id: 'media-id',
          permalink: 'https://www.instagram.com/reel/example/',
          media_type: 'VIDEO',
          like_count: 28,
          caption: 'Published caption'
        }]
      };
    } else if (parsedUrl.pathname.endsWith('/media-id/insights')) {
      result = { data: [{ name: 'views', values: [{ value: 987 }] }] };
    } else {
      throw new Error(`Unexpected Graph request: ${parsedUrl.pathname}`);
    }
    return { ok: true, status: 200, json: async () => result };
  };

  const insights = await getInstagramInsights('instagram-user-id', { fetchImpl });

  assert.equal(insights.followersTotal, 321);
  assert.equal(insights.followersGained, 7);
  assert.deepEqual(insights.latestReel, { views: 987, likes: 28 });
  assert.deepEqual(insights.reels[reelId], { views: 987, likes: 28 });
  assert.equal(requests.find((url) => url.pathname.endsWith('/instagram-user-id')).searchParams.get('access_token'), 'test-page-access-token');
  assert.equal(requests.filter((url) => url.pathname.endsWith('/media-id/insights')).length, 1);
});
