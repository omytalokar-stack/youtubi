import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import InstagramAccount from '../models/InstagramAccount.js';
import InstagramReel from '../models/InstagramReel.js';
import { encryptToken } from './cryptoService.js';
import {
  istSchedule, optimizeAndPublishInstagramReel, runInstagramScheduledTrigger,
  stageInstagramReel
} from './instagramService.js';

function fakeQuery(value) {
  return {
    select() { return this; },
    sort() { return this; },
    lean: async () => value
  };
}

test('stages an MP4 upload without requiring any title or caption', async (t) => {
  const originalExists = InstagramAccount.exists;
  const originalFindOne = InstagramAccount.findOne;
  const originalCreate = InstagramReel.create;
  const oldPublicApiUrl = process.env.PUBLIC_API_URL;
  process.env.PUBLIC_API_URL = 'https://api.example.test';
  InstagramAccount.exists = async () => true;
  InstagramAccount.findOne = () => fakeQuery({ _id: 'account-db-id' });
  let created;
  InstagramReel.create = async (input) => {
    created = input;
    return { ...input, status: 'staged' };
  };
  t.after(async () => {
    InstagramAccount.exists = originalExists;
    InstagramAccount.findOne = originalFindOne;
    InstagramReel.create = originalCreate;
    if (oldPublicApiUrl === undefined) delete process.env.PUBLIC_API_URL;
    else process.env.PUBLIC_API_URL = oldPublicApiUrl;
    if (created?.videoPath) await fs.rm(created.videoPath, { force: true });
  });

  const reel = await stageInstagramReel({
    accountId: 'ig-account-id',
    fileBuffer: Buffer.from('fake mp4 bytes'),
    filename: 'raw devotional reel.mp4'
  });

  assert.equal(reel.status, 'staged');
  assert.equal(created.filename, 'raw_devotional_reel.mp4');
  assert.match(created.videoUrl, /^https:\/\/api\.example\.test\/api\/instagram\/staged\//);
  assert.equal(created.videoPath, path.resolve('staged-reels', `${reel._id}.mp4`));
  assert.equal('caption' in created, false);
  assert.equal('title' in created, false);
  assert.equal((await fs.readFile(created.videoPath)).toString(), 'fake mp4 bytes');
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
  let completion;
  InstagramAccount.find = () => fakeQuery([{ _id: 'account-id', scheduleTimesIst: [schedule.time] }]);
  InstagramAccount.findOneAndUpdate = async () => ({ _id: 'account-id' });
  InstagramAccount.updateOne = async (_filter, update) => { completion = update; };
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
  assert.deepEqual(completion.$set, {
    lastScheduledDateIst: schedule.date,
    lastScheduledTimeIst: schedule.time
  });
  assert.deepEqual(completion.$unset, { schedulerLeaseExpiresAt: 1 });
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
  assert.match(requests[1].url.search, /fields=status_code/);
  assert.match(requests[2].url.pathname, /instagram-user-id\/media_publish$/);
  assert.equal(requests[2].init.body.get('creation_id'), 'container-id');
});
