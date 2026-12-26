import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import mongoose from 'mongoose';
import InstagramAccount from '../models/InstagramAccount.js';
import InstagramReel from '../models/InstagramReel.js';
import { decryptToken, encryptToken, signOAuthState, verifyOAuthState } from './cryptoService.js';
import { generateInstagramPackage } from './instagramOptimizer.js';

const GRAPH_VERSION = process.env.INSTAGRAM_GRAPH_VERSION || 'v24.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;
const STAGING_DIRECTORY = path.resolve(process.cwd(), 'staged-reels');
const GRIDFS_BUCKET_NAME = 'instagramReelVideos';
const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
const POLL_INTERVAL_MS = 5000;
const MAX_POLL_ATTEMPTS = 120;
const FFMPEG_TIMEOUT_MS = 480000;
const PROCESSING_LEASE_MS = 15 * 60 * 1000;
const SCHEDULER_LEASE_MS = 30 * 60 * 1000;
const MISSING_STAGED_UPLOAD_ERROR = 'Staged Reel file is missing after a service restart. Restage the video before publishing.';
const execFileAsync = promisify(execFile);
const OAUTH_SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'instagram_basic',
  'instagram_content_publish',
  'business_management'
];

function getOAuthConfig() {
  const appId = process.env.INSTAGRAM_APP_ID;
  const appSecret = process.env.INSTAGRAM_APP_SECRET;
  const redirectUri = process.env.INSTAGRAM_REDIRECT_URI ||
    (process.env.PUBLIC_API_URL ? `${process.env.PUBLIC_API_URL.replace(/\/$/, '')}/api/instagram/oauth/callback` : '');
  if (!appId || !appSecret || !redirectUri) {
    throw new Error('Configure INSTAGRAM_APP_ID, INSTAGRAM_APP_SECRET, and INSTAGRAM_REDIRECT_URI (or PUBLIC_API_URL).');
  }
  return { appId, appSecret, redirectUri };
}

export function createInstagramAuthorizationUrl() {
  const { appId, redirectUri } = getOAuthConfig();
  const state = signOAuthState({ purpose: 'instagram-connect' });
  const url = new URL(`https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth`);
  url.searchParams.set('client_id', appId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', OAUTH_SCOPES.join(','));
  url.searchParams.set('state', state);
  return url.toString();
}

async function graphRequest(endpoint, { method = 'GET', accessToken, params = {} } = {}, fetchImpl = fetch) {
  const url = new URL(`${GRAPH_BASE}/${endpoint.replace(/^\//, '')}`);
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (method === 'GET') url.searchParams.set(key, String(value));
    else body.set(key, String(value));
  }
  if (accessToken) {
    if (method === 'GET') url.searchParams.set('access_token', accessToken);
    else body.set('access_token', accessToken);
  }
  const response = await fetchImpl(url, {
    method,
    ...(method === 'GET' ? {} : { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.error) {
    throw new Error(result.error?.message || `Instagram Graph API request failed (${response.status}).`);
  }
  return result;
}

export async function connectInstagramAccount(code, { fetchImpl = fetch } = {}) {
  const { appId, appSecret, redirectUri } = getOAuthConfig();
  if (!code || typeof code !== 'string') throw new Error('Instagram OAuth code is missing.');
  const shortToken = await graphRequest('oauth/access_token', {
    params: { client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code }
  }, fetchImpl);
  const longToken = await graphRequest('oauth/access_token', {
    params: {
      grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret,
      fb_exchange_token: shortToken.access_token
    }
  }, fetchImpl);
  const pageList = await graphRequest('me/accounts', {
    accessToken: longToken.access_token,
    params: {
      fields: 'id,name,access_token,instagram_business_account{id,username,profile_picture_url},connected_instagram_account{id,username}'
    }
  }, fetchImpl);
  const pages = Array.isArray(pageList.data) ? pageList.data : [];
  console.info('Instagram OAuth: Facebook Pages returned:', pages.map((page) => ({
    id: page.id,
    name: page.name,
    hasAccessToken: Boolean(page.access_token),
    instagramBusinessAccountId: page.instagram_business_account?.id || null,
    connectedInstagramAccountId: page.connected_instagram_account?.id || null
  })));

  const professionalAccounts = [];
  for (const listedPage of pages) {
    let page = listedPage;
    let instagramAccountId =
      page.instagram_business_account?.id || page.connected_instagram_account?.id;

    if (!instagramAccountId && page.id && page.access_token) {
      console.info(`Instagram OAuth: Page ${page.id} (${page.name || 'unnamed'}) has no nested Instagram account; checking the Page endpoint.`);
      const pageDetails = await graphRequest(page.id, {
        accessToken: page.access_token,
        params: { fields: 'instagram_business_account,connected_instagram_account' }
      }, fetchImpl);
      page = {
        ...page,
        instagram_business_account: pageDetails.instagram_business_account,
        connected_instagram_account: pageDetails.connected_instagram_account
      };
      instagramAccountId =
        page.instagram_business_account?.id || page.connected_instagram_account?.id;
    }

    if (!instagramAccountId) {
      const reason = page.access_token
        ? 'neither lookup returned an Instagram Professional account'
        : 'no Page access token was available for fallback lookup';
      console.info(`Instagram OAuth: Page ${page.id || '(unknown)'} (${page.name || 'unnamed'}) did not match: ${reason}.`);
      continue;
    }
    if (!page.access_token) {
      console.info(`Instagram OAuth: Page ${page.id || '(unknown)'} (${page.name || 'unnamed'}) found Instagram account ${instagramAccountId} but did not match: no Page access token was returned.`);
      continue;
    }

    const instagramAccount = page.instagram_business_account?.id
      ? page.instagram_business_account
      : page.connected_instagram_account;
    console.info(`Instagram OAuth: Page ${page.id} (${page.name || 'unnamed'}) matched Instagram account ${instagramAccountId} via ${page.instagram_business_account?.id ? 'instagram_business_account' : 'connected_instagram_account'}.`);
    professionalAccounts.push({ ...page, instagramAccount, instagramAccountId });
  }
  if (!professionalAccounts.length) {
    throw new Error('No Instagram Professional account is linked to the authorized Facebook Page.');
  }
  for (const page of professionalAccounts) {
    const token = encryptToken(page.access_token);
    await InstagramAccount.findOneAndUpdate(
      { instagramAccountId: page.instagramAccountId },
      {
        $set: {
          instagramAccountId: page.instagramAccountId,
          pageId: page.id,
          username: page.instagramAccount.username || page.name,
          displayName: page.instagramAccount.username || page.name,
          accessToken: { ciphertext: token.refreshToken, iv: token.iv, authTag: token.authTag }
        },
        $setOnInsert: { enabled: false }
      },
      { upsert: true, new: true, runValidators: true }
    );
  }
  return professionalAccounts.map((page) => ({
    instagramAccountId: page.instagramAccountId,
    username: page.instagramAccount.username || page.name
  }));
}

export function sanitizeInstagramAccount(account) {
  const { accessToken, pageId, schedulerLeaseExpiresAt, schedulerLeaseToken, ...safeAccount } = account;
  return {
    ...safeAccount,
    igAccountId: account.igAccountId || account.instagramAccountId,
    displayName: account.displayName || account.username,
    linkedChannelId: account.linkedChannelId || '',
    autoPostEnabled: account.autoPostEnabled ?? account.enabled ?? false,
    publishTimeIst: account.publishTimeIst || account.scheduleTimesIst?.[0] || '16:00',
    lastAutoPostDate: account.lastAutoPostDate || account.lastScheduledDateIst || '',
    lastPostStatus: account.lastPostStatus || 'idle',
    lastPostError: account.lastPostError || ''
  };
}

function getStagedPublicUrl(reelId) {
  const baseUrl = process.env.PUBLIC_API_URL;
  if (!baseUrl) throw new Error('PUBLIC_API_URL must be configured so Instagram can fetch staged video files.');
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(parsed.hostname)) {
    throw new Error('PUBLIC_API_URL must use HTTPS so Instagram can fetch staged video files.');
  }
  return new URL(`/api/instagram/staged/${reelId}`, parsed.origin).toString();
}

function getInstagramVideoBucket() {
  if (!mongoose.connection.db) throw new Error('MongoDB must be connected to store staged Instagram Reels.');
  return new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: GRIDFS_BUCKET_NAME });
}

async function normalizeInstagramReel(sourcePath, outputPath) {
  await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-filter_threads', '1', '-threads', '1', '-i', sourcePath,
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', 'scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30',
    '-c:v', 'libx264', '-threads:v', '1', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-profile:v', 'high', '-level', '4.0',
    '-c:a', 'aac', '-b:a', '96k', '-ar', '48000', '-ac', '2',
    '-use_editlist', '0', '-movflags', '+faststart', outputPath
  ], { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
}

export async function stageInstagramReel({
  accountId, fileBuffer, fileStream, filename, videoUrl
}, { createVideoBucket = getInstagramVideoBucket, startProcessing = true } = {}) {
  if (!await InstagramAccount.exists({ instagramAccountId: accountId })) {
    throw new Error('Connected Instagram account not found.');
  }
  if (videoUrl !== undefined) {
    let parsed;
    try { parsed = new URL(videoUrl); } catch { throw new Error('videoUrl must be a valid HTTPS URL.'); }
    if (parsed.protocol !== 'https:') throw new Error('videoUrl must use HTTPS.');
    const reel = await InstagramReel.create({
      accountId: (await InstagramAccount.findOne({ instagramAccountId: accountId }).select('_id').lean())._id,
      videoUrl: parsed.toString(),
      sourceUrl: parsed.toString(),
      filename: path.basename(parsed.pathname) || 'remote-reel.mp4',
      videoMetadata: { sourceType: 'remote-url' }
    });
    return reel;
  }
  const hasFileBuffer = Buffer.isBuffer(fileBuffer) && fileBuffer.length > 0;
  const hasFileStream = fileStream && typeof fileStream.pipe === 'function';
  if (!hasFileBuffer && !hasFileStream) throw new Error('Upload a non-empty MP4 or provide an HTTPS videoUrl.');
  if (hasFileBuffer && fileBuffer.length > MAX_VIDEO_BYTES) throw new Error('Reel video must be smaller than 500 MB.');
  const safeFilename = path.basename(String(filename || 'reel.mp4')).replace(/[^\w.-]/g, '_');
  if (!/\.mp4$/i.test(safeFilename)) throw new Error('Only MP4 Reel uploads are supported.');
  await fs.mkdir(STAGING_DIRECTORY, { recursive: true });
  const reelId = new mongoose.Types.ObjectId().toString();
  const sourceStorageId = new mongoose.Types.ObjectId(reelId);
  const sourcePath = path.join(STAGING_DIRECTORY, `${reelId}.source.mp4`);
  let videoBucket;
  let uploadStream;
  let videoStored = false;
  let uploadedSize = hasFileBuffer ? fileBuffer.length : 0;
  try {
    if (hasFileStream) {
      let uploadTooLarge = false;
      const sizeLimit = new Transform({
        transform(chunk, _encoding, callback) {
          uploadedSize += chunk.length;
          if (uploadedSize > MAX_VIDEO_BYTES) {
            uploadTooLarge = true;
            callback();
            return;
          }
          callback(null, chunk);
        },
        flush(callback) {
          if (uploadTooLarge) {
            const error = new Error('Reel video must be smaller than 500 MB.');
            error.status = 413;
            callback(error);
            return;
          }
          callback();
        }
      });
      await pipeline(fileStream, sizeLimit, createWriteStream(sourcePath, { flags: 'wx' }));
    } else {
      await fs.writeFile(sourcePath, fileBuffer, { flag: 'wx' });
    }
    videoBucket = createVideoBucket();
    uploadStream = videoBucket.openUploadStreamWithId(sourceStorageId, `${reelId}.source.mp4`, {
      contentType: 'video/mp4'
    });
    await pipeline(createReadStream(sourcePath), uploadStream);
    videoStored = true;
    const account = await InstagramAccount.findOne({ instagramAccountId: accountId }).select('_id').lean();
    const reel = await InstagramReel.create({
      _id: reelId, accountId: account._id, sourceStorageId, videoUrl: getStagedPublicUrl(reelId),
      filename: safeFilename,
      videoMetadata: { fileSizeBytes: uploadedSize, sourceType: 'upload' },
      status: 'processing'
    });
    await fs.rm(sourcePath, { force: true });
    if (startProcessing) {
      void processInstagramStagedReels({ createVideoBucket }).catch((error) => {
        console.error('Instagram Reel background processing failed:', error.message);
      });
    }
    return reel;
  } catch (error) {
    if (uploadStream && !videoStored) {
      try {
        await uploadStream.abort();
      } catch (cleanupError) {
        console.error('Instagram Reel GridFS upload cleanup failed:', cleanupError.message);
      }
    }
    if (videoStored) {
      try {
        await videoBucket.delete(sourceStorageId);
      } catch (cleanupError) {
        console.error('Instagram Reel GridFS cleanup failed:', cleanupError.message);
      }
    }
    await Promise.all([
      fs.rm(sourcePath, { force: true })
    ]);
    throw error;
  }
}

async function processInstagramStagedReel(reel, { createVideoBucket }) {
  const reelId = String(reel._id);
  const sourcePath = path.join(STAGING_DIRECTORY, `${reelId}.source.mp4`);
  const videoPath = path.join(STAGING_DIRECTORY, `${reelId}.mp4`);
  const videoStorageId = new mongoose.Types.ObjectId();
  let videoBucket;
  let uploadStream;
  let videoStored = false;
  try {
    await fs.mkdir(STAGING_DIRECTORY, { recursive: true });
    videoBucket = createVideoBucket();
    const source = await videoBucket.find({ _id: reel.sourceStorageId }).next();
    if (!source) throw new Error('Staged Reel source is missing. Restage the video.');
    await pipeline(
      videoBucket.openDownloadStream(reel.sourceStorageId),
      createWriteStream(sourcePath, { flags: 'wx' })
    );
    await normalizeInstagramReel(sourcePath, videoPath);
    uploadStream = videoBucket.openUploadStreamWithId(videoStorageId, `${reelId}.mp4`, {
      contentType: 'video/mp4'
    });
    await pipeline(createReadStream(videoPath), uploadStream);
    videoStored = true;
    await InstagramReel.updateOne(
      { _id: reel._id, status: 'preparing' },
      {
        $set: {
          videoPath,
          videoStorageId,
          status: 'staged',
          error: ''
        },
        $unset: { sourceStorageId: 1 }
      }
    );
    await videoBucket.delete(reel.sourceStorageId);
  } catch (error) {
    if (uploadStream && !videoStored) {
      try { await uploadStream.abort(); } catch {}
    }
    if (videoStored) {
      try { await videoBucket.delete(videoStorageId); } catch {}
    }
    await InstagramReel.updateOne(
      { _id: reel._id, status: 'preparing' },
      { $set: { status: 'failed', error: error.message || 'Could not prepare this Reel.' } }
    );
    console.error('Instagram Reel preparation failed:', { reelId, error: error.message });
  } finally {
    await Promise.all([
      fs.rm(sourcePath, { force: true }),
      fs.rm(videoPath, { force: true })
    ]);
  }
}

export async function processInstagramStagedReels({
  createVideoBucket = getInstagramVideoBucket,
  now = new Date()
} = {}) {
  const staleBefore = new Date(now.getTime() - PROCESSING_LEASE_MS);
  const reel = await InstagramReel.findOneAndUpdate(
    {
      sourceStorageId: { $ne: null },
      $or: [
        { status: 'processing', processingStartedAt: null },
        { status: 'processing', processingStartedAt: { $exists: false } },
        { status: 'processing', processingStartedAt: { $lte: staleBefore } },
        { status: 'preparing', processingStartedAt: { $lte: staleBefore } }
      ]
    },
    { $set: { status: 'preparing', processingStartedAt: now } },
    { new: true }
  ).lean();
  if (!reel) return false;
  await processInstagramStagedReel(reel, { createVideoBucket });
  return true;
}

export async function getStagedVideoSource(reelId, { createVideoBucket = getInstagramVideoBucket } = {}) {
  if (!/^[\da-f]{24}$/i.test(reelId)) return null;
  const reel = await InstagramReel.findOne({ _id: reelId, status: { $in: ['staged', 'optimizing', 'publishing'] } })
    .select('videoPath videoStorageId').lean();
  if (!reel) return null;
  if (reel.videoPath) {
    try {
      const stats = await fs.stat(reel.videoPath);
      if (stats.isFile()) {
        return {
          size: stats.size,
          createReadStream: (start, end) => createReadStream(reel.videoPath, { start, end })
        };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (!reel.videoStorageId) return null;
  const bucket = createVideoBucket();
  const storedVideo = await bucket.find({ _id: reel.videoStorageId }).next();
  if (!storedVideo) return null;
  return {
    size: storedVideo.length,
    createReadStream: (start, end) => bucket.openDownloadStream(storedVideo._id, {
      start,
      end: end + 1
    })
  };
}

export async function deleteInstagramReel(reelId, {
  createVideoBucket = getInstagramVideoBucket
} = {}) {
  if (!/^[\da-f]{24}$/i.test(reelId)) return false;
  const reel = await InstagramReel.findOneAndDelete({
    _id: reelId,
    status: { $in: ['staged', 'failed'] }
  }).select('videoPath videoStorageId sourceStorageId');
  if (!reel) return false;

  const cleanupErrors = [];
  if (reel.videoPath) {
    const resolvedPath = path.resolve(reel.videoPath);
    const relativePath = path.relative(STAGING_DIRECTORY, resolvedPath);
    if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      cleanupErrors.push(new Error('Stored video path is outside the Instagram staging directory.'));
    } else {
      try {
        await fs.rm(resolvedPath, { force: true });
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
  }
  if (reel.videoStorageId) {
    try {
      const bucket = createVideoBucket();
      const storedVideo = await bucket.find({ _id: reel.videoStorageId }).next();
      if (storedVideo) await bucket.delete(reel.videoStorageId);
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (reel.sourceStorageId) {
      try {
        await createVideoBucket().delete(reel.sourceStorageId);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
  }
  if (cleanupErrors.length) {
    const details = cleanupErrors.map((error) => error.message).join('; ');
    const error = new Error(`Reel was removed, but staged media cleanup failed: ${details}`);
    error.status = 500;
    throw error;
  }
  return true;
}

function decryptInstagramAccessToken(account) {
  return decryptToken({
    refreshToken: account.accessToken.ciphertext,
    iv: account.accessToken.iv,
    authTag: account.accessToken.authTag
  });
}

function getMetricValues(result) {
  const data = Array.isArray(result?.data) ? result.data : [];
  return data.flatMap((metric) => Array.isArray(metric.values) ? metric.values : []);
}

async function getMediaViews(mediaId, accessToken, fetchImpl) {
  let viewsError = new Error('Instagram returned no view count.');
  try {
    const result = await graphRequest(`${mediaId}/insights`, {
      accessToken, params: { metric: 'views' }
    }, fetchImpl);
    const metric = Array.isArray(result.data) ? result.data.find((item) => item.name === 'views') : null;
    if (typeof metric?.values?.[0]?.value === 'number') return metric.values[0].value;
  } catch (error) {
    viewsError = error;
  }
  try {
    const result = await graphRequest(`${mediaId}/insights`, {
      accessToken, params: { metric: 'plays' }
    }, fetchImpl);
    const metric = Array.isArray(result.data) ? result.data.find((item) => item.name === 'plays') : null;
    if (typeof metric?.values?.[0]?.value === 'number') return metric.values[0].value;
    throw new Error('Instagram returned no plays count.');
  } catch (playsError) {
    const error = new Error(`Views and plays are unavailable: ${viewsError.message}; ${playsError.message}`);
    error.cause = playsError;
    throw error;
  }
}

export async function getInstagramInsights(instagramAccountId, { fetchImpl = fetch } = {}) {
  const account = await InstagramAccount.findOne({ instagramAccountId });
  if (!account) {
    const error = new Error('Connected Instagram account not found.');
    error.status = 404;
    throw error;
  }
  const accessToken = decryptInstagramAccessToken(account);
  const unavailableMetrics = {};
  let followersTotal = null;
  try {
    const profile = await graphRequest(instagramAccountId, {
      accessToken, params: { fields: 'followers_count' }
    }, fetchImpl);
    if (typeof profile.followers_count === 'number') followersTotal = profile.followers_count;
  } catch (error) {
    unavailableMetrics.followersTotal = error.message;
  }

  let followersGained = null;
  const until = Math.floor(Date.now() / 1000);
  try {
    const followerInsights = await graphRequest(`${instagramAccountId}/insights`, {
      accessToken,
      params: {
        metric: 'follower_count',
        period: 'day',
        since: until - 7 * 24 * 60 * 60,
        until
      }
    }, fetchImpl);
    const values = getMetricValues(followerInsights);
    if (values.length) {
      followersGained = values.reduce((total, item) =>
        total + (typeof item.value === 'number' ? item.value : 0), 0);
    }
  } catch (error) {
    unavailableMetrics.followersGained = error.message;
  }

  const publishedReels = await InstagramReel.find({
    accountId: account._id,
    status: 'published'
  }).select('_id publishedUrl publishedAt createdAt algorithmPackage.caption')
    .sort({ publishedAt: -1, createdAt: -1 }).limit(50).lean();

  let mediaItems = [];
  try {
    const mediaResult = await graphRequest(`${instagramAccountId}/media`, {
      accessToken,
      params: {
        fields: 'id,caption,timestamp,like_count,permalink,media_type',
        limit: 100
      }
    }, fetchImpl);
    mediaItems = Array.isArray(mediaResult.data) ? mediaResult.data : [];
  } catch (error) {
    unavailableMetrics.reels = error.message;
  }

  const normalizePermalink = (value) => typeof value === 'string' ? value.replace(/\/+$/, '') : '';
  const mediaByPermalink = new Map(mediaItems
    .filter((media) => media.permalink)
    .map((media) => [normalizePermalink(media.permalink), media]));
  const matchedReels = publishedReels.map((reel) => {
    const urlMatch = reel.publishedUrl && mediaByPermalink.get(normalizePermalink(reel.publishedUrl));
    const reelTimestamp = reel.publishedAt ? new Date(reel.publishedAt).getTime() : NaN;
    const timestampMatch = Number.isFinite(reelTimestamp) && reel.algorithmPackage?.caption
      ? mediaItems.find((media) => media.caption === reel.algorithmPackage.caption &&
        Math.abs(new Date(media.timestamp).getTime() - reelTimestamp) < 5 * 60 * 1000)
      : null;
    return { reel, media: urlMatch || timestampMatch || null };
  });
  const reelMetrics = {};
  for (let index = 0; index < matchedReels.length; index += 5) {
    await Promise.all(matchedReels.slice(index, index + 5).map(async ({ reel, media }) => {
      if (!media?.id) {
        reelMetrics[String(reel._id)] = { views: null, likes: null };
        return;
      }
      let views = null;
      try {
        views = await getMediaViews(media.id, accessToken, fetchImpl);
      } catch (error) {
        unavailableMetrics[String(reel._id)] = error.message;
      }
      reelMetrics[String(reel._id)] = {
        views,
        likes: typeof media.like_count === 'number' ? media.like_count : null
      };
    }));
  }

  const latestMedia = mediaItems.find((media) => media.media_type === 'VIDEO' || media.media_type === 'REELS');
  let latestViews = null;
  let latestLikes = null;
  if (latestMedia?.id) {
    latestLikes = typeof latestMedia.like_count === 'number' ? latestMedia.like_count : null;
    const matchingReel = matchedReels.find(({ media }) => media?.id === latestMedia.id);
    if (matchingReel) {
      latestViews = reelMetrics[String(matchingReel.reel._id)]?.views ?? null;
    } else {
      try {
        latestViews = await getMediaViews(latestMedia.id, accessToken, fetchImpl);
      } catch (error) {
        unavailableMetrics.latestReelViews = error.message;
      }
    }
  } else if (matchedReels.length) {
    const latestLocal = matchedReels[0];
    const metric = reelMetrics[String(latestLocal.reel._id)];
    latestViews = metric?.views ?? null;
    latestLikes = metric?.likes ?? null;
  }

  return {
    followersTotal,
    followersGained,
    latestReel: { views: latestViews, likes: latestLikes },
    reels: reelMetrics,
    unavailableMetrics
  };
}

async function publishGraphReel({ account, reel, algorithmPackage, fetchImpl, sleep, maxPollAttempts }) {
  const accessToken = decryptInstagramAccessToken(account);
  const created = await graphRequest(`${account.instagramAccountId}/media`, {
    method: 'POST',
    accessToken,
    params: {
      media_type: 'REELS',
      video_url: reel.videoUrl,
      caption: algorithmPackage.caption
    }
  }, fetchImpl);
  if (!created.id) throw new Error('Instagram did not return a Reel media container ID.');

  let finished = false;
  for (let attempt = 0; attempt < maxPollAttempts; attempt += 1) {
    const status = await graphRequest(created.id, {
      accessToken, params: { fields: 'status_code,status' }
    }, fetchImpl);
    if (status.status_code === 'FINISHED') {
      finished = true;
      break;
    }
    if (status.status_code === 'ERROR') {
      const details = [
        status.status ? `status: ${status.status}` : '',
        status.error_message ? `error: ${status.error_message}` : ''
      ].filter(Boolean).join('; ');
      throw new Error(`Instagram Reel container processing ended with ERROR${details ? ` (${details})` : ''}.`);
    }
    if (status.status_code === 'EXPIRED') {
      throw new Error('Instagram Reel container processing ended with EXPIRED.');
    }
    await sleep(POLL_INTERVAL_MS);
  }
  if (!finished) throw new Error('Instagram Reel container did not finish processing before the timeout.');

  const published = await graphRequest(`${account.instagramAccountId}/media_publish`, {
    method: 'POST', accessToken, params: { creation_id: created.id }
  }, fetchImpl);
  if (!published.id) throw new Error('Instagram did not return a published Reel ID.');
  const details = await graphRequest(published.id, {
    accessToken, params: { fields: 'permalink' }
  }, fetchImpl);
  return { mediaId: published.id, permalink: details.permalink || '' };
}

export async function optimizeAndPublishInstagramReel(reelId, {
  generatePackage = generateInstagramPackage,
  fetchImpl = fetch,
  sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  maxPollAttempts = MAX_POLL_ATTEMPTS
} = {}) {
  const reel = await InstagramReel.findOneAndUpdate(
    { _id: reelId, status: 'staged' },
    { $set: { status: 'optimizing', error: '' } },
    { new: true }
  );
  if (!reel) throw new Error('Staged Reel was not found or is already being processed.');
  let account;
  try {
    account = await InstagramAccount.findById(reel.accountId);
    if (!account) throw new Error('Connected Instagram account not found for this staged Reel.');
    if (reel.videoMetadata?.sourceType === 'upload' && !reel.videoStorageId) {
      try {
        await fs.access(reel.videoPath);
      } catch (error) {
        if (error.code === 'ENOENT') {
          throw new Error(MISSING_STAGED_UPLOAD_ERROR);
        }
        throw error;
      }
    }
    const algorithmPackage = await generatePackage({
      filename: reel.filename, account, videoMetadata: reel.videoMetadata
    });
    reel.algorithmPackage = algorithmPackage;
    reel.status = 'publishing';
    await reel.save();
    const publication = await publishGraphReel({
      account, reel, algorithmPackage, fetchImpl, sleep, maxPollAttempts
    });
    reel.status = 'published';
    reel.publishedUrl = publication.permalink;
    reel.publishedAt = new Date();
    await reel.save();
    console.info('Instagram Reel published:', {
      reelId: String(reel._id),
      instagramAccountId: account.instagramAccountId,
      publishedUrl: reel.publishedUrl,
      algorithmBreakdown: {
        hook: algorithmPackage.hook,
        hashtags: algorithmPackage.hashtags,
        altText: algorithmPackage.altText,
        firstComment: algorithmPackage.firstComment,
        bestPostingWindow: algorithmPackage.bestPostingWindow
      }
    });
    return { reel, mediaId: publication.mediaId, publishedUrl: reel.publishedUrl };
  } catch (error) {
    console.error('Instagram Reel optimization/publishing failed:', {
      reelId: String(reel._id),
      error: error.message
    });
    reel.status = 'failed';
    reel.error = error.message;
    await reel.save();
    throw error;
  } finally {
    let cleanupChanged = false;
    if (reel.videoPath) {
      await fs.rm(reel.videoPath, { force: true });
      reel.videoPath = '';
      cleanupChanged = true;
    }
    if (reel.videoStorageId) {
      try {
        await getInstagramVideoBucket().delete(reel.videoStorageId);
        reel.videoStorageId = null;
        cleanupChanged = true;
      } catch (error) {
        console.error('Instagram Reel GridFS cleanup failed:', {
          reelId: String(reel._id),
          error: error.message
        });
      }
    }
    if (cleanupChanged) await reel.save();
  }
}

export function verifyInstagramOAuthState(state) {
  const payload = verifyOAuthState(state);
  if (payload.purpose !== 'instagram-connect') throw new Error('Unexpected OAuth state purpose.');
  return payload;
}

export function istSchedule(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date);
  const value = (type) => parts.find((part) => part.type === type)?.value;
  return { date: `${value('year')}-${value('month')}-${value('day')}`, time: `${value('hour')}:${value('minute')}` };
}

async function acquireInstagramAccountLease(accountId, now = new Date(), extraFilter = {}) {
  const leaseToken = randomUUID();
  const account = await InstagramAccount.findOneAndUpdate(
    {
      _id: accountId,
      ...extraFilter,
      $or: [{ schedulerLeaseExpiresAt: null }, { schedulerLeaseExpiresAt: { $lte: now } }]
    },
    {
      $set: {
        schedulerLeaseExpiresAt: new Date(now.getTime() + SCHEDULER_LEASE_MS),
        schedulerLeaseToken: leaseToken
      }
    },
    { new: true }
  );
  return account ? leaseToken : '';
}

async function releaseInstagramAccountLease(accountId, leaseToken) {
  await InstagramAccount.updateOne(
    { _id: accountId, schedulerLeaseToken: leaseToken },
    { $unset: { schedulerLeaseExpiresAt: 1, schedulerLeaseToken: 1 } }
  );
}

async function withInstagramAccountLease(accountId, operation) {
  const leaseToken = await acquireInstagramAccountLease(accountId);
  if (!leaseToken) {
    const error = new Error('Another Instagram publish is already running for this account.');
    error.status = 409;
    throw error;
  }
  try {
    return await operation();
  } finally {
    await releaseInstagramAccountLease(accountId, leaseToken);
  }
}

async function findNextPublishableStagedReel(accountId) {
  while (true) {
    const reel = await InstagramReel.findOne({ accountId, status: 'staged' })
      .sort({ createdAt: 1 }).select('_id videoPath videoStorageId videoMetadata').lean();
    if (!reel) return null;
    if (reel.videoMetadata?.sourceType !== 'upload' || reel.videoStorageId) return reel;
    try {
      await fs.access(reel.videoPath);
      return reel;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    const failedReel = await InstagramReel.findOneAndUpdate(
      { _id: reel._id, status: 'staged' },
      { $set: { status: 'failed', error: MISSING_STAGED_UPLOAD_ERROR } },
      { new: true }
    );
    if (failedReel) {
      console.warn('Skipping staged Instagram Reel with missing local/GridFS media:', {
        reelId: String(reel._id),
        accountId: String(accountId),
        error: MISSING_STAGED_UPLOAD_ERROR
      });
    }
  }
}

export async function publishNextInstagramReel(accountId, options) {
  return withInstagramAccountLease(accountId, async () => {
    const reel = await findNextPublishableStagedReel(accountId);
    if (!reel) {
      const error = new Error('No staged Reel is available for this Instagram account.');
      error.status = 409;
      throw error;
    }
    return optimizeAndPublishInstagramReel(String(reel._id), options);
  });
}

export async function publishInstagramReel(reelId, options) {
  const reel = await InstagramReel.findById(reelId).select('accountId').lean();
  if (!reel) throw new Error('Staged Reel was not found or is already being processed.');
  return withInstagramAccountLease(reel.accountId, () =>
    optimizeAndPublishInstagramReel(reelId, options));
}

export async function runInstagramScheduledTrigger({ now = new Date(), publish = optimizeAndPublishInstagramReel } = {}) {
  const schedule = istSchedule(now);
  const accounts = await InstagramAccount.find({
    $and: [
      { $or: [{ autoPostEnabled: true }, { enabled: true }] },
      { $or: [{ schedulerLeaseExpiresAt: null }, { schedulerLeaseExpiresAt: { $lte: now } }] }
    ]
  }).select(
    '_id instagramAccountId autoPostEnabled publishTimeIst lastAutoPostDate lastPostStatus ' +
    'scheduleTimesIst enabled lastScheduledDateIst lastScheduledTimeIst schedulerLeaseExpiresAt'
  ).lean();
  const results = [];
  for (const account of accounts) {
    const isPerAccountSchedule = account.autoPostEnabled === true;
    const isLegacySchedule = !isPerAccountSchedule &&
      account.enabled === true && Array.isArray(account.scheduleTimesIst);
    if (!isPerAccountSchedule && !isLegacySchedule) continue;
    const lastScheduledTime = account.lastScheduledDateIst === schedule.date
      ? account.lastScheduledTimeIst
      : '';
    const scheduledTime = isPerAccountSchedule
      ? account.lastAutoPostDate === schedule.date ||
        !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(account.publishTimeIst || '') ||
        account.publishTimeIst > schedule.time
        ? ''
        : account.publishTimeIst
      : [...(account.scheduleTimesIst || [])].sort()
        .find((time) => time <= schedule.time && (!lastScheduledTime || time > lastScheduledTime));
    if (!scheduledTime) continue;
    let leaseToken;
    try {
      leaseToken = await acquireInstagramAccountLease(account._id, now, isPerAccountSchedule
        ? { autoPostEnabled: true, lastAutoPostDate: { $ne: schedule.date } }
        : { $nor: [{ lastScheduledDateIst: schedule.date, lastScheduledTimeIst: scheduledTime }] });
    } catch (error) {
      console.error(
        `Unable to lock scheduled Instagram account ${account.instagramAccountId || account._id}:`,
        error.message
      );
      continue;
    }
    if (!leaseToken) continue;
    try {
      const reel = await findNextPublishableStagedReel(account._id);
      if (!reel) {
        if (isPerAccountSchedule) {
          await InstagramAccount.updateOne({ _id: account._id }, {
            $set: { lastPostStatus: 'queued', lastPostError: '' }
          });
        } else {
          await InstagramAccount.updateOne({ _id: account._id }, {
            $set: { lastScheduledDateIst: schedule.date, lastScheduledTimeIst: scheduledTime }
          });
        }
        continue;
      }
      const result = await publish(String(reel._id));
      results.push({ accountId: account.instagramAccountId || String(account._id), result });
      await InstagramAccount.updateOne({ _id: account._id }, {
        $set: isPerAccountSchedule
          ? { lastAutoPostDate: schedule.date, lastPostStatus: 'published', lastPostError: '' }
          : { lastScheduledDateIst: schedule.date, lastScheduledTimeIst: scheduledTime }
      });
    } catch (error) {
      console.error(
        `Scheduled Instagram Reel publish failed for account ${account.instagramAccountId || account._id}:`,
        error.message
      );
      try {
        if (isPerAccountSchedule) {
          await InstagramAccount.updateOne(
            { _id: account._id },
            {
              $set: {
                lastAutoPostDate: schedule.date,
                lastPostStatus: 'failed',
                lastPostError: error.message
              }
            }
          );
        }
      } catch (statusError) {
        console.error(
          `Unable to record scheduled Instagram failure for account ${account.instagramAccountId || account._id}:`,
          statusError.message
        );
      }
    } finally {
      try {
        await releaseInstagramAccountLease(account._id, leaseToken);
      } catch (error) {
        console.error(
          `Unable to release scheduled Instagram lock for account ${account.instagramAccountId || account._id}:`,
          error.message
        );
      }
    }
  }
  return { results };
}

export { MAX_VIDEO_BYTES, STAGING_DIRECTORY };
