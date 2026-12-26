import express, { Router } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import mongoose from 'mongoose';
import InstagramAccount from '../models/InstagramAccount.js';
import InstagramReel from '../models/InstagramReel.js';
import ChannelProfile from '../models/ChannelProfile.js';
import { isAllowedFrontendOrigin } from '../config/cors.js';
import {
  createInstagramAuthorizationUrl, connectInstagramAccount, getStagedVideoSource,
  deleteInstagramReel, getInstagramInsights, publishInstagramReel,
  publishNextInstagramReel, sanitizeInstagramAccount, stageInstagramReel, verifyInstagramOAuthState
} from '../services/instagramService.js';

const router = Router();
const publishTimePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const languages = ['Hindi', 'Hinglish', 'Marathi', 'English'];
const SESSION_COOKIE = 'instagram_omes_session';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

function getAccountFilter(id) {
  return /^[\da-f]{24}$/i.test(id) && mongoose.Types.ObjectId.isValid(id)
    ? { _id: id }
    : { instagramAccountId: id };
}

function sanitizeReel(reel) {
  const record = typeof reel.toObject === 'function' ? reel.toObject() : reel;
  const { videoPath, ...safeReel } = record;
  return safeReel;
}

function secretsMatch(supplied, expected) {
  if (typeof supplied !== 'string' || !expected) return false;
  const suppliedBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expected);
  return suppliedBytes.length === expectedBytes.length && timingSafeEqual(suppliedBytes, expectedBytes);
}

function getCookie(req, name) {
  const prefix = `${name}=`;
  const item = (req.get('cookie') || '').split(';').map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  return item ? item.slice(prefix.length) : '';
}

function createSessionToken(secret, expiresAt) {
  const payload = String(expiresAt);
  const signature = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function hasValidSession(req, secret = process.env.CRON_SECRET) {
  if (!secret) return false;
  const token = getCookie(req, SESSION_COOKIE);
  const separator = token.indexOf('.');
  if (separator <= 0) return false;
  const payload = token.slice(0, separator);
  const expiresAt = Number(payload);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(payload).digest('base64url'));
  const supplied = Buffer.from(token.slice(separator + 1));
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

function isTrustedFrontendRequest(req) {
  const origin = req.get('origin');
  if (origin) return isAllowedFrontendOrigin(origin);
  return req.get('sec-fetch-site') === 'same-origin';
}

function setSessionCookie(req, res, token, maxAge) {
  const secure = process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER) || req.secure;
  const attributes = [
    `${SESSION_COOKIE}=${token}`, 'Path=/api/instagram', `Max-Age=${maxAge}`,
    'HttpOnly', 'SameSite=Lax'
  ];
  if (secure) attributes.push('Secure');
  res.append('Set-Cookie', attributes.join('; '));
}

function requireInstagramAccess(req, res, next) {
  const expected = process.env.CRON_SECRET;
  if (!expected) return res.status(503).json({ error: 'CRON_SECRET is not configured.' });
  if (secretsMatch(req.get('x-cron-secret'), expected)) return next();
  if (hasValidSession(req, expected) && isTrustedFrontendRequest(req)) return next();
  return res.status(401).json({ error: 'Instagram OMES access is not authorized.' });
}

router.post('/session', (req, res) => {
  const expected = process.env.CRON_SECRET;
  if (!expected) return res.status(503).json({ error: 'CRON_SECRET is not configured.' });
  if (!isAllowedFrontendOrigin(req.get('origin'))) {
    return res.status(403).json({ error: 'Instagram OMES can only be unlocked from a configured frontend.' });
  }
  if (!secretsMatch(req.body?.secret, expected)) {
    return res.status(401).json({ error: 'Invalid Instagram OMES access secret.' });
  }
  const expiresAt = Date.now() + SESSION_TTL_SECONDS * 1000;
  setSessionCookie(req, res, createSessionToken(expected, expiresAt), SESSION_TTL_SECONDS);
  res.set('Cache-Control', 'no-store').json({ authenticated: true, expiresAt });
});

router.get('/session', (req, res) => {
  res.set('Cache-Control', 'no-store').json({
    authenticated: hasValidSession(req),
    expiresInSeconds: SESSION_TTL_SECONDS
  });
});

router.delete('/session', (req, res) => {
  setSessionCookie(req, res, '', 0);
  res.status(204).end();
});

router.post('/connect', requireInstagramAccess, (req, res, next) => {
  try { res.json({ url: createInstagramAuthorizationUrl() }); } catch (error) { next(error); }
});

router.get('/oauth/callback', async (req, res) => {
  const target = new URL('/', process.env.PUBLIC_APP_URL || 'http://localhost:5173');
  try {
    if (req.query.error) throw new Error(String(req.query.error_description || req.query.error));
    verifyInstagramOAuthState(req.query.state);
    const accounts = await connectInstagramAccount(req.query.code);
    target.searchParams.set('instagram_connected', '1');
    target.searchParams.set('instagram_account_count', String(accounts.length));
  } catch (error) {
    target.searchParams.set('instagram_error', error.message || 'Instagram authorization failed.');
  }
  res.redirect(target.toString());
});

router.get('/accounts', requireInstagramAccess, async (req, res, next) => {
  try {
    const accounts = await InstagramAccount.find({}).sort({ createdAt: 1 }).lean();
    const linkedChannelIds = [...new Set(accounts.map((account) => account.linkedChannelId).filter(Boolean))];
    const channels = linkedChannelIds.length
      ? await ChannelProfile.find({ channelId: { $in: linkedChannelIds } }).select('channelId channelTitle').lean()
      : [];
    const channelById = new Map(channels.map((channel) => [channel.channelId, channel]));
    res.set('Cache-Control', 'no-store').json({
      accounts: accounts.map((account) => ({
        ...sanitizeInstagramAccount(account),
        linkedChannel: account.linkedChannelId
          ? channelById.get(account.linkedChannelId) || {
            channelId: account.linkedChannelId,
            channelTitle: ''
          }
          : null
      }))
    });
  } catch (error) { next(error); }
});

router.post('/accounts/switch', requireInstagramAccess, async (req, res, next) => {
  try {
    const accountId = req.body?.accountId || req.body?.igAccountId;
    if (typeof accountId !== 'string' || !accountId.trim()) {
      return res.status(400).json({ error: 'accountId is required to switch the active Instagram account.' });
    }
    const account = await InstagramAccount.findOne(getAccountFilter(accountId.trim())).lean();
    if (!account) return res.status(404).json({ error: 'Connected Instagram account not found.' });
    await InstagramAccount.updateMany({ isActive: true }, { $set: { isActive: false } });
    const activeAccount = await InstagramAccount.findOneAndUpdate(
      { _id: account._id },
      { $set: { isActive: true } },
      { new: true, runValidators: true }
    ).lean();
    res.set('Cache-Control', 'no-store').json({ account: sanitizeInstagramAccount(activeAccount) });
  } catch (error) { next(error); }
});

router.patch('/accounts/:accountId/schedule', requireInstagramAccess, async (req, res, next) => {
  try {
    const input = req.body;
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return res.status(400).json({ error: 'Instagram schedule settings are required.' });
    }
    const keys = Object.keys(input);
    if (!keys.length || keys.some((key) => !['autoPostEnabled', 'publishTimeIst'].includes(key))) {
      return res.status(400).json({ error: 'Only autoPostEnabled and publishTimeIst can be updated.' });
    }
    if (input.autoPostEnabled !== undefined && typeof input.autoPostEnabled !== 'boolean') {
      return res.status(400).json({ error: 'autoPostEnabled must be a boolean.' });
    }
    if (input.publishTimeIst !== undefined &&
        (typeof input.publishTimeIst !== 'string' || !publishTimePattern.test(input.publishTimeIst))) {
      return res.status(400).json({ error: 'publishTimeIst must use HH:MM 24-hour format.' });
    }
    const filter = getAccountFilter(req.params.accountId);
    const current = await InstagramAccount.findOne(filter)
      .select('autoPostEnabled publishTimeIst').lean();
    if (!current) return res.status(404).json({ error: 'Connected Instagram account not found.' });
    const nextTime = input.publishTimeIst ?? current.publishTimeIst ?? '16:00';
    const changed = input.publishTimeIst !== undefined && nextTime !== current.publishTimeIst;
    const enabled = input.autoPostEnabled ?? current.autoPostEnabled ?? false;
    const reenabled = input.autoPostEnabled === true && !current.autoPostEnabled;
    const account = await InstagramAccount.findOneAndUpdate(filter, {
      $set: {
        ...(input.autoPostEnabled !== undefined ? {
          autoPostEnabled: input.autoPostEnabled,
          enabled: input.autoPostEnabled
        } : {}),
        ...(input.publishTimeIst !== undefined ? {
          publishTimeIst: input.publishTimeIst,
          scheduleTimesIst: [input.publishTimeIst]
        } : {})
      },
      ...((changed || reenabled)
        ? { $unset: { lastAutoPostDate: 1, lastScheduledDateIst: 1, lastScheduledTimeIst: 1 } }
        : {})
    }, { new: true, runValidators: true }).lean();
    if (!account) return res.status(404).json({ error: 'Connected Instagram account not found.' });
    res.json({ account: sanitizeInstagramAccount({ ...account, autoPostEnabled: enabled }) });
  } catch (error) { next(error); }
});

router.post('/accounts/:accountId/publish-now', requireInstagramAccess, async (req, res, next) => {
  try {
    const account = await InstagramAccount.findOne(getAccountFilter(req.params.accountId)).select('_id').lean();
    if (!account) return res.status(404).json({ error: 'Connected Instagram account not found.' });
    try {
      const result = await publishNextInstagramReel(account._id);
      await InstagramAccount.updateOne(
        { _id: account._id },
        { $set: { lastPostStatus: 'published', lastPostError: '' } }
      );
      res.json({ result: { ...result, reel: sanitizeReel(result.reel) } });
    } catch (error) {
      if (error.status !== 409) {
        await InstagramAccount.updateOne(
          { _id: account._id },
          { $set: { lastPostStatus: 'failed', lastPostError: error.message } }
        );
      }
      throw error;
    }
  } catch (error) { next(error); }
});

router.patch('/accounts/:accountId', requireInstagramAccess, async (req, res, next) => {
  try {
    const input = req.body;
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return res.status(400).json({ error: 'Instagram account settings are required.' });
    }
    const allowed = [
      'niche', 'language', 'toneAndStyle', 'fixedFooter', 'coreHashtags',
      'scheduleTimesIst', 'enabled', 'linkedChannelId'
    ];
    const keys = Object.keys(input);
    if (!keys.length || keys.some((key) => !allowed.includes(key))) {
      return res.status(400).json({ error: 'Only Instagram algorithm DNA and schedule settings can be updated.' });
    }
    if (input.language !== undefined && !languages.includes(input.language)) {
      return res.status(400).json({ error: 'Unsupported Instagram caption language.' });
    }
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled must be a boolean.' });
    }
    if (input.scheduleTimesIst !== undefined &&
        (!Array.isArray(input.scheduleTimesIst) || input.scheduleTimesIst.some((time) =>
          typeof time !== 'string' || !publishTimePattern.test(time)))) {
      return res.status(400).json({ error: 'scheduleTimesIst must contain valid HH:MM times.' });
    }
    if (input.coreHashtags !== undefined &&
        (!Array.isArray(input.coreHashtags) || input.coreHashtags.some((tag) => typeof tag !== 'string'))) {
      return res.status(400).json({ error: 'coreHashtags must be an array of strings.' });
    }
    if (input.linkedChannelId !== undefined && typeof input.linkedChannelId !== 'string') {
      return res.status(400).json({ error: 'linkedChannelId must be a channel ID or an empty string.' });
    }
    const update = {};
    const unset = {};
    for (const field of ['niche', 'language', 'toneAndStyle', 'fixedFooter', 'enabled']) {
      if (input[field] !== undefined) update[field] = input[field];
    }
    if (input.coreHashtags !== undefined) update.coreHashtags = input.coreHashtags
      .map((tag) => tag.trim().replace(/^#/, '')).filter(Boolean).slice(0, 20);
    if (input.scheduleTimesIst !== undefined) {
      update.scheduleTimesIst = [...new Set(input.scheduleTimesIst)];
    }
    if (input.linkedChannelId !== undefined) {
      const linkedChannelId = input.linkedChannelId.trim();
      if (linkedChannelId && !await ChannelProfile.exists({ channelId: linkedChannelId })) {
        return res.status(404).json({ error: 'YouTube channel profile not found.' });
      }
      const target = await InstagramAccount.findOne(getAccountFilter(req.params.accountId)).select('_id').lean();
      if (!target) return res.status(404).json({ error: 'Connected Instagram account not found.' });
      if (linkedChannelId && await InstagramAccount.exists({ linkedChannelId, _id: { $ne: target._id } })) {
        return res.status(409).json({ error: 'This YouTube channel is already linked to another Instagram account.' });
      }
      if (linkedChannelId) update.linkedChannelId = linkedChannelId;
      else unset.linkedChannelId = 1;
    }
    if (input.scheduleTimesIst !== undefined || input.enabled === true) {
      const current = await InstagramAccount.findOne({ instagramAccountId: req.params.accountId })
        .select('scheduleTimesIst enabled').lean();
      if (!current) return res.status(404).json({ error: 'Connected Instagram account not found.' });
      const currentTimes = [...(current.scheduleTimesIst || [])].sort();
      const updatedTimes = [...(update.scheduleTimesIst || currentTimes)].sort();
      const scheduleChanged = currentTimes.length !== updatedTimes.length ||
        currentTimes.some((time, index) => time !== updatedTimes[index]);
      const reenabled = input.enabled === true && !current.enabled;
      if (scheduleChanged || reenabled) {
        unset.lastScheduledDateIst = 1;
        unset.lastScheduledTimeIst = 1;
      }
    }
    const account = await InstagramAccount.findOneAndUpdate(
      getAccountFilter(req.params.accountId),
      { $set: update, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
      { new: true, runValidators: true }
    ).lean();
    if (!account) return res.status(404).json({ error: 'Connected Instagram account not found.' });
    res.json({ account: sanitizeInstagramAccount(account) });
  } catch (error) { next(error); }
});

router.get('/reels', requireInstagramAccess, async (req, res, next) => {
  try {
    const filter = {};
    if (req.query.accountId) {
      const account = await InstagramAccount.findOne({ instagramAccountId: req.query.accountId }).select('_id').lean();
      if (!account) return res.status(404).json({ error: 'Connected Instagram account not found.' });
      filter.accountId = account._id;
    }
    const reels = await InstagramReel.find(filter).select('-videoPath').sort({ createdAt: -1 }).limit(50).lean();
    res.set('Cache-Control', 'no-store').json({ reels });
  } catch (error) { next(error); }
});

router.delete('/reels/:reelId', requireInstagramAccess, async (req, res, next) => {
  try {
    if (!/^[\da-f]{24}$/i.test(req.params.reelId)) {
      return res.status(400).json({ error: 'A valid Reel ID is required.' });
    }
    const deleted = await deleteInstagramReel(req.params.reelId);
    if (!deleted) {
      return res.status(404).json({ error: 'Staged or failed Reel not found, or it is currently being processed.' });
    }
    res.status(204).end();
  } catch (error) { next(error); }
});

router.get('/insights', requireInstagramAccess, async (req, res, next) => {
  try {
    const accountId = req.query.accountId;
    if (typeof accountId !== 'string' || !accountId.trim()) {
      return res.status(400).json({ error: 'accountId is required to load Instagram insights.' });
    }
    res.set('Cache-Control', 'no-store').json(await getInstagramInsights(accountId));
  } catch (error) { next(error); }
});

router.post('/stage', requireInstagramAccess, async (req, res, next) => {
  try {
    const contentType = req.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    const isVideoUpload = contentType === 'video/mp4' || contentType === 'application/octet-stream';
    const accountId = isVideoUpload ? req.get('x-instagram-account-id') : req.body?.accountId;
    if (!accountId || typeof accountId !== 'string') {
      return res.status(400).json({ error: 'accountId is required to stage a Reel.' });
    }
    if (!isVideoUpload && req.body?.videoUrl === undefined) {
      return res.status(400).json({ error: 'Provide an MP4 upload or HTTPS videoUrl; captions are not required.' });
    }
    const reel = await stageInstagramReel({
      accountId,
      fileStream: isVideoUpload ? req : undefined,
      filename: isVideoUpload ? decodeURIComponent(req.get('x-file-name') || 'reel.mp4') : undefined,
      videoUrl: isVideoUpload ? undefined : req.body.videoUrl
    });
    res.status(201).json({ reel: sanitizeReel(reel) });
  } catch (error) { next(error); }
});

router.get('/staged/:reelId', async (req, res, next) => {
  try {
    const source = await getStagedVideoSource(req.params.reelId);
    if (!source || source.size <= 0) return res.status(404).end();
    const rangeHeader = req.get('range');
    let start = 0;
    let end = source.size - 1;
    let statusCode = 200;
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
      if (!match || (!match[1] && !match[2])) {
        return res.status(416).set('Content-Range', `bytes */${source.size}`).end();
      }
      if (!match[1]) {
        const suffixLength = Number(match[2]);
        if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
          return res.status(416).set('Content-Range', `bytes */${source.size}`).end();
        }
        start = Math.max(source.size - suffixLength, 0);
      } else {
        start = Number(match[1]);
        end = match[2] ? Number(match[2]) : source.size - 1;
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= source.size || end < start) {
        return res.status(416).set('Content-Range', `bytes */${source.size}`).end();
      }
      end = Math.min(end, source.size - 1);
      statusCode = 206;
    }

    res.status(statusCode).set({
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Content-Length': String(end - start + 1),
      'Content-Type': 'video/mp4',
      ...(statusCode === 206 ? { 'Content-Range': `bytes ${start}-${end}/${source.size}` } : {})
    });
    const videoStream = source.createReadStream(start, end);
    videoStream.on('error', (error) => {
      if (res.headersSent) res.destroy(error);
      else next(error);
    });
    videoStream.pipe(res);
  } catch (error) { next(error); }
});

router.post('/optimize-publish/:id', requireInstagramAccess, async (req, res, next) => {
  try {
    const result = await publishInstagramReel(req.params.id);
    res.json({ result: { ...result, reel: sanitizeReel(result.reel) } });
  } catch (error) { next(error); }
});

router.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error.status || (req.path === '/stage' ? 400 : 500);
  res.status(status).json({ error: error.message || 'Instagram request failed.' });
});

export default router;
