import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { ensureExecutable } from '../scripts/ensure-media-binary-permissions.js';
import {
  buildFallbackCaptionPackage, buildYoutubeUrl, buildYtDlpArguments, createClipBridgeEngine,
  createClipBridgeJob,
  resolveClipBridgeTools, selectPeakEnergySegment, stageClipThroughOmesRoute, summarizeClipHistory,
  validateHookSegment
} from './clip_bridge_engine.js';

const channelId = 'UCchannel';
const videoId = 'abcdefghijk';
const jobId = '0123456789abcdef01234567';

test('makes bundled media binaries executable on POSIX hosts', { skip: process.platform === 'win32' }, async (t) => {
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'clippulse-executable-test-'));
  t.after(() => fs.rm(tempDirectory, { recursive: true, force: true }));
  const binaryPath = path.join(tempDirectory, 'yt-dlp');
  await fs.writeFile(binaryPath, 'binary');
  await fs.chmod(binaryPath, 0o644);
  await ensureExecutable(binaryPath);
  assert.equal((await fs.stat(binaryPath)).mode & 0o111, 0o111);
});

test('uses bundled ClipPulse executables by default and preserves explicit host overrides', async () => {
  const tools = resolveClipBridgeTools({});
  for (const executable of Object.values(tools)) {
    assert.ok(path.isAbsolute(executable));
    await fs.access(executable);
  }
  assert.deepEqual(resolveClipBridgeTools({
    YT_DLP_PATH: 'custom-yt-dlp',
    FFMPEG_PATH: 'custom-ffmpeg',
    FFPROBE_PATH: 'custom-ffprobe'
  }), {
    ytDlp: 'custom-yt-dlp',
    ffmpeg: 'custom-ffmpeg',
    ffprobe: 'custom-ffprobe'
  });
  assert.deepEqual(resolveClipBridgeTools({
    YT_DLP_PATH: 'yt-dlp',
    FFMPEG_PATH: 'ffmpeg',
    FFPROBE_PATH: 'ffprobe'
  }), tools);
});

test('configures yt-dlp to use Node for JavaScript extraction and the bundled FFmpeg path', () => {
  const tools = resolveClipBridgeTools({});
  const args = buildYtDlpArguments('https://youtube.com/watch?v=test', 'source.mp4', tools);
  assert.ok(args.includes(`node:${process.execPath}`));
  assert.deepEqual(args.slice(args.indexOf('--ffmpeg-location'), args.indexOf('--ffmpeg-location') + 2), [
    '--ffmpeg-location', tools.ffmpeg
  ]);
});

test('validates Gemini timestamps and centers the requested output duration', () => {
  assert.deepEqual(
    validateHookSegment({ start_sec: 22, end_sec: 47 }, 90, 20),
    { start_sec: 24.5, end_sec: 44.5 }
  );
  assert.equal(validateHookSegment({ start_sec: -1, end_sec: 15 }, 90, 15), null);
  assert.equal(validateHookSegment({ start_sec: 10, end_sec: 41 }, 90, 20), null);
  assert.deepEqual(
    validateHookSegment({ start_sec: 70, end_sec: 90 }, 90, 30),
    { start_sec: 60, end_sec: 90 }
  );
});

test('audio-energy fallback selects a bounded window around the loudest half-second', () => {
  const pcm = Buffer.alloc(40 * 8000 * 2);
  for (let index = 14 * 8000 * 2; index < 15 * 8000 * 2; index += 2) pcm.writeInt16LE(20_000, index);
  const selected = selectPeakEnergySegment(pcm, 40, 15);
  assert.deepEqual(selected, { start_sec: 6.75, end_sec: 21.75 });
  assert.equal(selectPeakEnergySegment(Buffer.alloc(100), 40, 20).end_sec, 20);
  assert.throws(() => selectPeakEnergySegment(Buffer.alloc(0), 10, 15), /shorter|audio/i);
});

test('fallback SEO captions include the exact full-song URL, CTA, and channel DNA tags', () => {
  const youtubeUrl = buildYoutubeUrl(videoId);
  const captions = buildFallbackCaptionPackage({
    hook: 'A chorus you will remember',
    videoTitle: 'A new song',
    youtubeUrl,
    hashtags: ['VisvaKarta', '#HindiMusic'],
    channelProfile: { niche: 'Hindi devotional music', language: 'Hindi' }
  });
  for (const caption of Object.values(captions)) {
    assert.ok(caption.includes(youtubeUrl));
    assert.ok(caption.includes('Poora song YouTube par sunein — link bio/caption mein'));
    assert.ok(caption.includes('#VisvaKarta'));
    assert.ok(caption.includes('#HindiMusic'));
  }
});

test('Mongo cooldown guard rejects repeated video IDs for the configured window', async () => {
  let inserted;
  const model = {
    async updateMany() {},
    async create(record) {
      if (inserted) {
        const error = new Error('duplicate key');
        error.code = 11000;
        throw error;
      }
      inserted = record;
      return record;
    }
  };
  const getCandidates = async () => [{ videoId, title: 'Song', views: 10 }];
  const first = await createClipBridgeJob({
    channelId,
    videoId,
    durationSec: 20,
    Job: model,
    getCandidates,
    cooldownDays: 12,
    targetInstagramAccountId: 'ig-account',
    targetInstagramHandle: '@testhandle',
    saveFacebookPackage: true
  });
  assert.equal(first.cooldown_guard, true);
  assert.equal(first.youtube_url, `https://www.youtube.com/watch?v=${videoId}`);
  assert.equal(first.target_instagram_account_id, 'ig-account');
  assert.equal(first.target_instagram_handle, '@testhandle');
  assert.equal(first.save_facebook_reels_package, true);
  await assert.rejects(
    createClipBridgeJob({ channelId, videoId, durationSec: 20, Job: model, getCandidates, cooldownDays: 12 }),
    (error) => error.status === 409 && /12-day cooldown/.test(error.message)
  );
});

test('pre-job temp purge removes completed/orphan folders but preserves active jobs', async (t) => {
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'clippulse-purge-test-'));
  t.after(() => fs.rm(tempDirectory, { recursive: true, force: true }));
  const activeId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const completedId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  await Promise.all([
    fs.mkdir(path.join(tempDirectory, activeId)),
    fs.mkdir(path.join(tempDirectory, completedId)),
    fs.mkdir(path.join(tempDirectory, 'orphan'))
  ]);
  const engine = createClipBridgeEngine({
    Job: { find: () => fakeQuery([{ _id: activeId }]) },
    tempDirectory
  });
  await engine.purgeTemporaryFiles();
  assert.deepEqual((await fs.readdir(tempDirectory)).sort(), [activeId]);
});

test('OMES adapter streams through the existing protected stage route', async () => {
  let requestUrl;
  let request;
  const reel = { _id: 'omes-reel-id', videoUrl: 'https://api.example.test/api/instagram/staged/omes-reel-id' };
  await stageClipThroughOmesRoute({
    accountId: 'ig-account',
    fileStream: Readable.from(Buffer.from('clip')),
    filename: 'abcdefghijk-clippulse.mp4'
  }, {
    secret: 'server-secret',
    baseUrl: 'https://api.example.test',
    fetchImpl: async (url, options) => {
      requestUrl = url;
      request = options;
      for await (const _chunk of options.body) {}
      return { ok: true, json: async () => ({ reel }) };
    }
  });
  assert.equal(requestUrl.toString(), 'https://api.example.test/api/instagram/stage');
  assert.equal(request.method, 'POST');
  assert.equal(request.redirect, 'error');
  assert.equal(request.headers['x-cron-secret'], 'server-secret');
  assert.equal(request.headers['x-instagram-account-id'], 'ig-account');
  assert.equal(request.headers['content-type'], 'video/mp4');
  assert.equal(request.duplex, 'half');
});

function fakeQuery(value) {
  return {
    select() { return this; },
    sort() { return this; },
    lean: async () => value
  };
}

async function createHarness(t, { failAt } = {}) {
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'clippulse-test-'));
  t.after(() => fs.rm(tempDirectory, { recursive: true, force: true }));
  const record = {
    _id: jobId,
    channel_id: channelId,
    video_id: videoId,
    video_title: 'Song title',
    youtube_url: buildYoutubeUrl(videoId),
    duration_sec: 20,
    target_instagram_account_id: 'ig-account',
    target_instagram_handle: '@testhandle',
    save_facebook_reels_package: true,
    video: { title: 'Song title', tags: ['HindiMusic'], privacyStatus: 'public' },
    status: 'queued'
  };
  const jobModel = {
    async findById() { return record; },
    find() { return fakeQuery([{ _id: jobId }]); },
    async findByIdAndUpdate(_id, update) {
      Object.assign(record, update.$set);
      return record;
    }
  };
  const staged = [];
  const engine = createClipBridgeEngine({
    Job: jobModel,
    Account: { findOne: () => fakeQuery({ instagramAccountId: 'ig-account' }) },
    Profile: { findOne: () => fakeQuery({ niche: 'music', metadataBlueprint: { coreTags: ['ChannelDNA'] } }) },
    tempDirectory,
    getVideoContext: async () => ({ transcript: 'A lyric from the chorus' }),
    downloadVideo: async (_id, sourcePath) => fs.writeFile(sourcePath, 'source-video'),
    getVideoDuration: async () => 120,
    extractAnalysisAudio: async (_source, audioPath, pcmPath) => {
      await fs.writeFile(audioPath, 'audio');
      await fs.writeFile(pcmPath, Buffer.alloc(64000));
    },
    analyzeHook: async () => {
      if (failAt === 'analysis') throw new Error('Gemini offline');
      return { start_sec: 40, end_sec: 65, hook_line: 'A powerful chorus' };
    },
    generateCaptions: async () => ({
      ig_caption: 'Instagram caption',
      fb_caption: 'Facebook caption'
    }),
    renderClip: async ({ outputPath }) => {
      if (failAt === 'render') throw new Error('FFmpeg failed');
      await fs.writeFile(outputPath, 'rendered-mp4');
    },
    stageReel: async (options) => {
      staged.push(options);
      for await (const _chunk of options.fileStream) {}
      return { _id: 'omes-reel-id' };
    }
  });
  return { engine, record, staged, tempDirectory };
}

test('OMES adapter hands off the rendered MP4 through the existing staging contract and deletes temp files', async (t) => {
  const { engine, record, staged, tempDirectory } = await createHarness(t);
  await engine.processClipBridgeJob(jobId);
  assert.equal(record.status, 'staged_to_omes');
  assert.equal(record.source_deleted, true);
  assert.ok(record.cleaned_up_at instanceof Date);
  assert.equal(record.omes_reel_id, 'omes-reel-id');
  assert.equal(record.target_instagram_account_id, 'ig-account');
  assert.equal(record.target_instagram_handle, '@testhandle');
  assert.equal(record.save_facebook_reels_package, true);
  assert.equal(staged.length, 1);
  assert.equal(staged[0].accountId, 'ig-account');
  assert.ok(staged[0].fileStream);
  assert.equal(staged[0].filename, `${videoId}-clippulse.mp4`);
  assert.equal(Object.hasOwn(staged[0], 'caption'), false);
  assert.deepEqual(await fs.readdir(tempDirectory), []);
});

test('all source and intermediate artifacts are removed and exact FFmpeg failure details are stored', async (t) => {
  const { engine, record, tempDirectory } = await createHarness(t, { failAt: 'render' });
  await assert.rejects(engine.processClipBridgeJob(jobId), /FFmpeg failed/);
  assert.equal(record.status, 'failed');
  assert.equal(record.failed_stage, 'rendering');
  assert.match(record.error_message, /FFmpeg.*FFmpeg failed/);
  assert.equal(record.source_deleted, true);
  assert.ok(record.cleaned_up_at instanceof Date);
  assert.deepEqual(await fs.readdir(tempDirectory), []);
});

test('history summary counters reflect staged, failed, and newest records', () => {
  const history = [
    { status: 'staged_to_omes', created_at: '2026-02-01T10:00:00Z' },
    { status: 'failed', created_at: '2026-02-03T10:00:00Z' },
    { status: 'rendering', created_at: '2026-02-02T10:00:00Z' }
  ];
  assert.deepEqual(summarizeClipHistory(history), {
    total_clips: 3,
    staged_to_omes: 1,
    failed_clips: 1,
    last_clip_at: new Date('2026-02-03T10:00:00Z')
  });
});
