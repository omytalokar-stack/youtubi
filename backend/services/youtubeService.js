import { google } from 'googleapis';
import YouTubeCredential from '../models/YouTubeCredential.js';
import ChannelProfile from '../models/ChannelProfile.js';
import BrainMemory from '../models/BrainMemory.js';
import VideoLog from '../models/VideoLog.js';
import OmesAuditLog from '../models/OmesAuditLog.js';
import AutomationLock from '../models/AutomationLock.js';
import { decryptToken, encryptToken, signOAuthState } from './cryptoService.js';
import { generateOmesMetadata } from './metadataOptimizer.js';
import { pruneChannelLogs } from './logCleanupService.js';

const YOUTUBE_UPLOAD_SCOPE = 'https://www.googleapis.com/auth/youtube.upload';
const YOUTUBE_EDIT_SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';
const MAX_YOUTUBE_TAGS_LENGTH = 450;
const OMES_LOCK_TTL_MS = 15 * 60 * 1000;
const MAX_CAPTION_BYTES = 2 * 1024 * 1024;
const MAX_THUMBNAIL_BYTES = 5 * 1024 * 1024;

function createOAuthClient() {
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, OAUTH_REDIRECT_URI } = process.env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !OAUTH_REDIRECT_URI) throw new Error('Google OAuth environment settings are incomplete.');
  return new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, OAUTH_REDIRECT_URI);
}

function scopes() {
  const configured = process.env.YOUTUBE_SCOPES ||
    'https://www.googleapis.com/auth/youtube.upload,https://www.googleapis.com/auth/youtube.readonly,https://www.googleapis.com/auth/yt-analytics.readonly';
  return [...new Set([...configured.split(',').map((scope) => scope.trim()).filter(Boolean), YOUTUBE_EDIT_SCOPE])];
}

async function ensureChannelDocuments(channelId, channelTitle) {
  if (!await ChannelProfile.exists({ channelId })) {
    let profile;
    for (let attempt = 0; attempt < 5 && !profile; attempt += 1) {
      const profiles = await ChannelProfile.find({}).select('automation.scheduleHourIST automation.scheduleMinuteIST').lean();
      const occupied = new Set(profiles.map((item) => `${item.automation.scheduleHourIST}:${item.automation.scheduleMinuteIST}`));
      const firstSlot = 10 * 60;
      let slot = -1;
      for (let offset = 0; offset < 1440; offset += 1) {
        const minuteOfDay = (firstSlot + offset) % 1440;
        if (!occupied.has(`${Math.floor(minuteOfDay / 60)}:${minuteOfDay % 60}`)) {
          slot = minuteOfDay;
          break;
        }
      }
      if (slot < 0) throw new Error('All 1,440 IST minute schedule slots are assigned. Free a slot before adding another channel.');
      try {
        profile = await ChannelProfile.create({
          channelId, channelTitle,
          automation: { scheduleHourIST: Math.floor(slot / 60), scheduleMinuteIST: slot % 60 }
        });
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
    }
    if (!profile) throw new Error('Could not reserve a unique IST schedule slot after several attempts.');
  }
  await BrainMemory.findOneAndUpdate(
    { channelId }, { $setOnInsert: { channelId } }, { upsert: true, new: true }
  );
}

export function getAuthorizationUrl() {
  const oauth2 = createOAuthClient();
  return oauth2.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent select_account',
    scope: scopes(),
    state: signOAuthState({ purpose: 'youtube-connect' })
  });
}

export async function connectYouTubeAccount(code) {
  const oauth2 = createOAuthClient();
  const { tokens } = await oauth2.getToken(code);
  if (!tokens.refresh_token) throw new Error('Google did not return a refresh token. Revoke the app grant and connect again.');
  oauth2.setCredentials(tokens);
  const youtube = google.youtube({ version: 'v3', auth: oauth2 });
  const response = await youtube.channels.list({ part: ['snippet'], mine: true, maxResults: 50 });
  const channels = response.data.items || [];
  for (const channel of channels) {
    const channelId = channel.id;
    const encrypted = encryptToken(tokens.refresh_token);
    const channelTitle = channel.snippet?.title || channelId;
    await YouTubeCredential.findOneAndUpdate({ channelId }, {
      channelId, channelTitle, thumbnailUrl: channel.snippet?.thumbnails?.default?.url || '',
      ...encrypted, scopes: tokens.scope?.split(' ') || scopes()
    }, { upsert: true, new: true, runValidators: true });
    await ensureChannelDocuments(channelId, channelTitle);
  }
  return channels.map((channel) => ({
    channelId: channel.id,
    channelTitle: channel.snippet?.title || channel.id,
    thumbnailUrl: channel.snippet?.thumbnails?.default?.url || ''
  }));
}

export async function getChannelAuth(channelId, requiredScope = '') {
  const credential = await YouTubeCredential.findOne({ channelId }).lean();
  if (!credential) throw new Error(`YouTube channel ${channelId} is not connected.`);
  const hasFullYoutubeScope = credential.scopes?.includes('https://www.googleapis.com/auth/youtube');
  const hasUploadScope = credential.scopes?.includes(YOUTUBE_UPLOAD_SCOPE) ||
    credential.scopes?.includes(YOUTUBE_EDIT_SCOPE);
  const hasEditScope = credential.scopes?.includes(YOUTUBE_EDIT_SCOPE);
  const hasRequiredScope = requiredScope === YOUTUBE_UPLOAD_SCOPE
    ? hasUploadScope || hasFullYoutubeScope
    : requiredScope === YOUTUBE_EDIT_SCOPE
      ? hasEditScope || hasFullYoutubeScope
      : credential.scopes?.includes(requiredScope) || hasFullYoutubeScope;
  if (requiredScope && !hasRequiredScope) {
    const permission = requiredScope === YOUTUBE_UPLOAD_SCOPE ? 'video upload' : 'private/unlisted video editing';
    const error = new Error(`YouTube ${permission} permission is missing for channel ${channelId}. Reconnect this channel and approve the required YouTube permissions.`);
    error.status = 403;
    throw error;
  }
  if (!credential.refreshToken || !credential.iv || !credential.authTag) {
    const error = new Error(`Saved YouTube refresh token is incomplete for channel ${channelId}. Reconnect this channel.`);
    error.status = 401;
    throw error;
  }
  const oauth2 = createOAuthClient();
  let refreshToken;
  try {
    refreshToken = decryptToken(credential);
  } catch (cause) {
    if (/TOKEN_ENCRYPTION_KEY/.test(cause.message)) throw cause;
    const error = new Error(`Saved YouTube refresh token could not be decrypted for channel ${channelId}. Reconnect this channel.`, { cause });
    error.status = 401;
    throw error;
  }
  if (!refreshToken) {
    const error = new Error(`Saved YouTube refresh token is empty for channel ${channelId}. Reconnect this channel.`);
    error.status = 401;
    throw error;
  }
  oauth2.setCredentials({ refresh_token: refreshToken });
  return oauth2;
}

export async function listConnectedChannels() {
  return YouTubeCredential.find({}).select('channelId channelTitle thumbnailUrl').sort({ channelTitle: 1 }).lean();
}

async function fetchRecentUploadIds(youtube, channelId, limit, channelResponse) {
  const channel = channelResponse || await youtube.channels.list({
    part: ['contentDetails'],
    id: [channelId],
    maxResults: 1
  });
  const uploadsPlaylistId = channel.data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploadsPlaylistId) return [];

  const playlist = await youtube.playlistItems.list({
    part: ['contentDetails'],
    playlistId: uploadsPlaylistId,
    maxResults: limit
  });
  return (playlist.data.items || [])
    .map((item) => item.contentDetails?.videoId || item.snippet?.resourceId?.videoId)
    .filter(Boolean);
}

async function fetchLiveChannelStats(channelId) {
  const auth = await getChannelAuth(channelId);
  const youtube = google.youtube({ version: 'v3', auth });
  const channelResponse = await youtube.channels.list({
    part: ['statistics', 'snippet', 'contentDetails'],
    id: [channelId]
  });
  const channel = channelResponse.data.items?.[0];
  if (!channel) throw new Error(`YouTube returned no channel for ${channelId}.`);
  const videoIds = await fetchRecentUploadIds(youtube, channelId, 10, channelResponse);
  const details = videoIds.length ? await youtube.videos.list({ part: ['statistics', 'snippet'], id: videoIds }) : { data: { items: [] } };
  const analyticsByVideo = videoIds.length ? await fetchAnalyticsMetrics(auth, channelId, videoIds) : new Map();
  const analytics = google.youtubeAnalytics({ version: 'v2', auth });
  let watchTimeMinutes = 0;
  const watchByVideo = new Map();
  try {
    const end = new Date();
    const start = new Date(end.getTime() - 28 * 86400000);
    const dateString = (date) => date.toISOString().slice(0, 10);
    const report = await analytics.reports.query({
      ids: 'channel==MINE', startDate: dateString(start), endDate: dateString(end),
      metrics: 'estimatedMinutesWatched'
    });
    watchTimeMinutes = Number(report.data.rows?.[0]?.[0] || 0);
    if (videoIds.length) {
      const videoReport = await analytics.reports.query({
        ids: 'channel==MINE', startDate: dateString(start), endDate: dateString(end),
        dimensions: 'video', metrics: 'estimatedMinutesWatched', filters: `video==${videoIds.join(',')}`
      });
      (videoReport.data.rows || []).forEach(([id, minutes]) => watchByVideo.set(id, Number(minutes)));
    }
  } catch (error) {
    if (error.code !== 403 && error.code !== 400) throw error;
    console.warn(`YouTube Analytics unavailable for ${channelId}: ${error.message}`);
  }
  const stats = {
    channel: { channelId, channelTitle: channel.snippet?.title, thumbnailUrl: channel.snippet?.thumbnails?.default?.url || '' },
    kpis: {
      views: Number(channel.statistics?.viewCount || 0),
      subscribers: Number(channel.statistics?.subscriberCount || 0),
      watchTimeMinutes,
      videos: Number(channel.statistics?.videoCount || 0)
    },
    recentVideos: (details.data.items || []).map((video) => ({
      videoId: video.id, title: video.snippet?.title || '', publishedAt: video.snippet?.publishedAt || '',
      views: Number(video.statistics?.viewCount || 0), likes: Number(video.statistics?.likeCount || 0),
      watchTimeMinutes: watchByVideo.get(video.id) || analyticsByVideo.get(video.id)?.watchTimeMinutes || 0,
      impressions: analyticsByVideo.get(video.id)?.impressions || 0,
      ctr: analyticsByVideo.get(video.id)?.ctr || 0,
      averageViewDuration: analyticsByVideo.get(video.id)?.averageViewDuration || 0,
      retention: analyticsByVideo.get(video.id)?.retention || 0
    }))
  };
  await persistChannelStats(channelId, stats);
  return stats;
}

function isYouTubeRateLimitError(error) {
  const status = Number(error?.response?.status || error?.status || error?.code);
  const reason = error?.errors?.[0]?.reason || error?.response?.data?.error?.errors?.[0]?.reason || '';
  return status === 429 || status >= 500 ||
    /quotaExceeded|rateLimitExceeded|userRateLimitExceeded/i.test(reason);
}

export async function getCachedChannelStats(channelId) {
  const profile = await ChannelProfile.findOne({ channelId }).lean();
  if (!profile) return null;
  const videos = await VideoLog.find({ channelId }).sort({ publishedAt: -1 }).limit(10).lean();
  const savedStats = profile.youtubeStats || {};
  if (!savedStats.syncedAt && !videos.length) return null;
  return {
    channel: { channelId, channelTitle: profile.channelTitle, thumbnailUrl: '' },
    kpis: {
      views: Number(savedStats.viewCount || 0),
      subscribers: Number(savedStats.subscriberCount || 0),
      watchTimeMinutes: Number(savedStats.watchTimeMinutes || 0),
      videos: Number(savedStats.videoCount || 0)
    },
    recentVideos: videos.map((video) => ({
      videoId: video.videoId,
      title: video.title,
      publishedAt: video.publishedAt ? new Date(video.publishedAt).toISOString() : '',
      views: Number(video.views || 0),
      likes: Number(video.likes || 0),
      watchTimeMinutes: Number(video.watchTimeMinutes || 0),
      impressions: Number(video.impressions || 0),
      ctr: Number(video.ctr || 0),
      averageViewDuration: Number(video.averageViewDuration || 0),
      retention: Number(video.retention || 0)
    }))
  };
}

export async function getChannelStats(channelId) {
  try {
    return await fetchLiveChannelStats(channelId);
  } catch (error) {
    if (!isYouTubeRateLimitError(error)) throw error;
    const cachedStats = await getCachedChannelStats(channelId);
    if (!cachedStats) throw error;
    console.warn(`YouTube stats refresh limited for ${channelId}; serving saved statistics.`);
    return cachedStats;
  }
}

export async function persistChannelStats(channelId, stats) {
  const profile = await ChannelProfile.findOneAndUpdate(
    { channelId },
    { $set: { youtubeStats: {
      subscriberCount: stats.kpis.subscribers,
      viewCount: stats.kpis.views,
      videoCount: stats.kpis.videos,
      watchTimeMinutes: stats.kpis.watchTimeMinutes,
      syncedAt: new Date()
    } } },
    { new: true, runValidators: true }
  );
  if (!profile) throw new Error(`Channel profile not found for ${channelId}; YouTube statistics were not saved.`);

  if (stats.recentVideos.length) {
    await VideoLog.bulkWrite(stats.recentVideos.map((video) => ({
      updateOne: {
        filter: { channelId, videoId: video.videoId },
        update: {
          $set: {
            title: video.title,
            publishedAt: video.publishedAt ? new Date(video.publishedAt) : new Date(),
            views: video.views,
            likes: video.likes,
            impressions: video.impressions,
            ctr: video.ctr,
            averageViewDuration: video.averageViewDuration,
            retention: video.retention,
            watchTimeMinutes: video.watchTimeMinutes
          },
          $setOnInsert: { hook: '', script: '', tags: [] }
        },
        upsert: true
      }
    })));
  }
}

export async function fetchAnalyticsMetrics(auth, channelId, videoIds, makeAnalytics = google.youtubeAnalytics) {
  const analytics = makeAnalytics({ version: 'v2', auth });
  const endDate = new Date().toISOString().slice(0, 10);
  const startDate = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
  const reports = await Promise.all([
    { metrics: 'averageViewDuration,averageViewPercentage,estimatedMinutesWatched', fields: ['averageViewDuration', 'retention', 'watchTimeMinutes'] },
    { metrics: 'subscribersGained', fields: ['subscriberGain'] }
  ].map(async ({ metrics, fields }) => {
    try {
      const report = await analytics.reports.query({
        ids: 'channel==MINE',
        startDate,
        endDate,
        dimensions: 'video',
        metrics,
        filters: `video==${videoIds.join(',')}`
      });
      return (report.data.rows || []).map((row) => [row[0], Object.fromEntries(
        fields.map((field, index) => [field, Number(row[index + 1] || 0)])
      )]);
    } catch (error) {
      if (error.code !== 403 && error.code !== 400) throw error;
      console.warn(`Per-video YouTube Analytics (${metrics}) unavailable for ${channelId}: ${error.message}`);
      return [];
    }
  }));
  const result = new Map();
  reports.flat().forEach(([videoId, values]) => {
    result.set(videoId, { ...(result.get(videoId) || {}), ...values });
  });
  return result;
}

export async function fetchChannelDiscoveryInsights(channelId, dependencies = {}) {
  const getAuth = dependencies.getAuth || getChannelAuth;
  const makeAnalytics = dependencies.makeAnalytics || ((auth) => google.youtubeAnalytics({ version: 'v2', auth }));
  const auth = await getAuth(channelId);
  const analytics = makeAnalytics(auth);
  const endDate = new Date().toISOString().slice(0, 10);
  const startDate = new Date(Date.now() - 28 * 86400000).toISOString().slice(0, 10);
  const runReport = async (label, query) => {
    try {
      const report = await analytics.reports.query({
        ids: 'channel==MINE', startDate, endDate, ...query
      });
      return report.data.rows || [];
    } catch (error) {
      if (error.code !== 400 && error.code !== 403) throw error;
      console.warn(`YouTube ${label} insights unavailable for ${channelId}: ${error.message}`);
      return [];
    }
  };
  const [trafficRows, viewerRows, demographicRows, regionRows, searchRows] = await Promise.all([
    runReport('traffic-source', {
      dimensions: 'insightTrafficSourceType', metrics: 'views,estimatedMinutesWatched'
    }),
    runReport('viewer-type', { dimensions: 'viewerType', metrics: 'views' }),
    runReport('demographic', { dimensions: 'ageGroup,gender', metrics: 'viewerPercentage' }),
    runReport('region', { dimensions: 'country', metrics: 'viewerPercentage' }),
    runReport('search-term', {
      dimensions: 'insightTrafficSourceType,insightTrafficSourceDetail',
      metrics: 'views',
      filters: 'insightTrafficSourceType==YT_SEARCH'
    })
  ]);
  const totalViewerTypes = viewerRows.reduce((sum, row) => sum + Number(row[1] || 0), 0);
  const viewerTypeShares = Object.fromEntries(viewerRows.map(([type, views]) => [
    String(type || '').toLowerCase(),
    totalViewerTypes ? Number(views || 0) / totalViewerTypes : 0
  ]));
  const viewerTypes = {
    newShare: viewerTypeShares.new || 0,
    casualShare: viewerTypeShares.casual || 0,
    regularShare: viewerTypeShares.regular || 0
  };
  const demographics = demographicRows.map(([ageGroup, gender, viewerPercentage]) => ({
    ageGroup: String(ageGroup || ''),
    gender: String(gender || ''),
    viewerPercentage: Number(viewerPercentage || 0)
  }));
  const regions = regionRows
    .map(([country, viewerPercentage]) => ({ country: String(country || ''), viewerPercentage: Number(viewerPercentage || 0) }))
    .sort((left, right) => right.viewerPercentage - left.viewerPercentage);
  const searchTerms = searchRows
    .map((row) => ({ term: String(row[1] || '').trim(), views: Number(row[2] || 0) }))
    .filter((item) => item.term)
    .sort((left, right) => right.views - left.views)
    .slice(0, 20)
    .map((item) => item.term);
  const trafficSources = trafficRows.map(([source, views, minutesWatched]) => ({
    source: String(source || ''),
    views: Number(views || 0),
    minutesWatched: Number(minutesWatched || 0)
  }));
  const totalTrafficViews = trafficSources.reduce((sum, item) => sum + item.views, 0);
  const searchViews = trafficSources.find((item) => item.source === 'YT_SEARCH')?.views || 0;
  return {
    trafficSources,
    searchTerms,
    demographics,
    regions,
    viewerTypes,
    viewerMixAvailable: viewerRows.length > 0,
    signals: {
      weakYouTubeSearch: totalTrafficViews > 0 && searchViews / totalTrafficViews < 0.1
    }
  };
}

function durationSeconds(isoDuration = '') {
  const match = String(isoDuration).match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!match) return 0;
  return Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
}

export function inferYouTubeVideoFormat(video) {
  const duration = durationSeconds(video.contentDetails?.duration);
  if (duration > 180) return 'longForm';
  const shortMarker = [video.snippet?.title, ...(video.snippet?.tags || [])]
    .filter(Boolean)
    .join(' ')
    .match(/#shorts?\b/i);
  return shortMarker ? 'shorts' : 'unknown';
}

export async function fetchRecentVideoAnalytics(channelId, limit = 30, dependencies = {}) {
  const getAuth = dependencies.getAuth || getChannelAuth;
  const makeYouTube = dependencies.makeYouTube || ((auth) => google.youtube({ version: 'v3', auth }));
  const fetchMetrics = dependencies.fetchMetrics || fetchAnalyticsMetrics;
  const auth = await getAuth(channelId);
  const youtube = makeYouTube(auth);
  const boundedLimit = Math.min(Math.max(Math.trunc(Number(limit) || 30), 1), 50);
  const videoIds = await fetchRecentUploadIds(youtube, channelId, boundedLimit);
  if (!videoIds.length) return [];

  const [details, analyticsByVideo] = await Promise.all([
    youtube.videos.list({ part: ['snippet', 'statistics', 'contentDetails'], id: videoIds }),
    fetchMetrics(auth, channelId, videoIds)
  ]);
  return (details.data.items || []).map((video) => {
    const analytics = analyticsByVideo.get(video.id) || {};
    return {
      videoId: video.id,
      format: inferYouTubeVideoFormat(video),
      title: video.snippet?.title || '',
      tags: video.snippet?.tags || [],
      publishedAt: video.snippet?.publishedAt || '',
      views: Number(video.statistics?.viewCount || analytics.views || 0),
      impressions: analytics.impressions || 0,
      ctr: analytics.ctr || 0,
      averageViewDuration: analytics.averageViewDuration || 0,
      retention: analytics.retention || 0,
      uniqueViewers: analytics.uniqueViewers || 0,
      subscriberGain: analytics.subscriberGain || 0,
      likes: Number(video.statistics?.likeCount || analytics.likes || 0),
      watchTimeMinutes: analytics.watchTimeMinutes || 0
    };
  });
}

export async function getChannelVideosHistory(channelId, maxResults = 25, dependencies = {}) {
  const limit = Math.min(Math.max(Math.trunc(Number(maxResults) || 25), 1), 50);
  const getAuth = dependencies.getAuth || getChannelAuth;
  const makeYouTube = dependencies.makeYouTube || ((auth) => google.youtube({ version: 'v3', auth }));
  const auth = await getAuth(channelId, YOUTUBE_EDIT_SCOPE);
  const youtube = makeYouTube(auth);
  const channelResponse = await youtube.channels.list({
    part: ['contentDetails'],
    id: [channelId],
    maxResults: 1
  });
  const uploadsPlaylistId = channelResponse.data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploadsPlaylistId) return [];

  const playlistResponse = await youtube.playlistItems.list({
    part: ['contentDetails', 'snippet'],
    playlistId: uploadsPlaylistId,
    maxResults: limit
  });
  const videoIds = (playlistResponse.data.items || [])
    .map((item) => item.contentDetails?.videoId || item.snippet?.resourceId?.videoId)
    .filter(Boolean);
  if (!videoIds.length) return [];

  const videoResponse = await youtube.videos.list({
    part: ['snippet', 'status', 'statistics'],
    id: videoIds
  });
  const videosById = new Map((videoResponse.data.items || []).map((video) => [video.id, video]));
  return videoIds.map((videoId) => {
    const video = videosById.get(videoId);
    if (!video) return null;
    return {
      videoId,
      title: video.snippet?.title || '',
      description: video.snippet?.description || '',
      tags: video.snippet?.tags || [],
      thumbnailUrl: video.snippet?.thumbnails?.maxres?.url ||
        video.snippet?.thumbnails?.high?.url ||
        video.snippet?.thumbnails?.standard?.url ||
        video.snippet?.thumbnails?.medium?.url ||
        video.snippet?.thumbnails?.default?.url || '',
      categoryId: video.snippet?.categoryId || '',
      defaultLanguage: video.snippet?.defaultLanguage,
      defaultAudioLanguage: video.snippet?.defaultAudioLanguage,
      publishedAt: video.snippet?.publishedAt || '',
      privacyStatus: video.status?.privacyStatus || 'private',
      selfDeclaredMadeForKids: video.status?.selfDeclaredMadeForKids ?? video.status?.madeForKids,
      embeddable: video.status?.embeddable,
      license: video.status?.license,
      publicStatsViewable: video.status?.publicStatsViewable,
      views: Number(video.statistics?.viewCount || 0),
      likes: Number(video.statistics?.likeCount || 0)
    };
  }).filter(Boolean);
}

function parseCaptionText(captions) {
  const lines = String(captions || '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed &&
        !/^WEBVTT(?:\s|$)/i.test(trimmed) &&
        !/^NOTE(?:\s|$)/i.test(trimmed) &&
        !/^\d+$/.test(trimmed) &&
        !/^(?:\d{2}:)?\d{2}:\d{2}[.,]\d{3}\s+-->/.test(trimmed);
    })
    .map((line) => line
      .replace(/<\d{2}:\d{2}:\d{2}[.,]\d{3}>/g, '')
      .replace(/<\/?[^>]+>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/\s+/g, ' ')
      .trim())
    .filter(Boolean);
  return lines.filter((line, index) => line !== lines[index - 1]).join(' ').slice(0, 12000);
}

async function readCaptionData(data) {
  if (typeof data === 'string') {
    const buffer = Buffer.from(data);
    if (buffer.length > MAX_CAPTION_BYTES) throw new Error('The YouTube caption track exceeds the allowed size.');
    return buffer;
  }
  if (Buffer.isBuffer(data)) {
    if (data.length > MAX_CAPTION_BYTES) throw new Error('The YouTube caption track exceeds the allowed size.');
    return data;
  }
  if (data instanceof ArrayBuffer) {
    if (data.byteLength > MAX_CAPTION_BYTES) throw new Error('The YouTube caption track exceeds the allowed size.');
    return Buffer.from(data);
  }
  if (!data || typeof data[Symbol.asyncIterator] !== 'function') {
    throw new Error('YouTube returned caption data in an unsupported format.');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of data) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_CAPTION_BYTES) throw new Error('The YouTube caption track exceeds the allowed size.');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, bytes);
}

function isCaptionNotReadyError(error) {
  const status = Number(error?.code || error?.response?.status);
  return status === 404 || status === 409 ||
    /caption.{0,30}(not ready|not available|not found|processing|syncing|pending)|(?:not ready|not available|processing|syncing|pending).{0,30}caption/i
      .test(String(error?.message || ''));
}

async function fetchThumbnailImage(url, fetchImage = fetch) {
  if (!url) return null;
  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== 'https:') throw new Error('The YouTube thumbnail URL must use HTTPS.');
  const response = await fetchImage(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`Could not fetch the YouTube thumbnail (HTTP ${response.status}).`);
  const contentLength = Number(response.headers?.get?.('content-length') || 0);
  if (contentLength > MAX_THUMBNAIL_BYTES) throw new Error('The YouTube thumbnail exceeds the allowed size.');
  const image = Buffer.from(await response.arrayBuffer());
  if (!image.length || image.length > MAX_THUMBNAIL_BYTES) {
    throw new Error('The YouTube thumbnail is empty or exceeds the allowed size.');
  }
  const mimeType = String(response.headers?.get?.('content-type') || 'image/jpeg').split(';')[0].trim();
  if (!/^image\/(?:jpeg|png|webp)$/i.test(mimeType)) {
    throw new Error(`Unsupported YouTube thumbnail content type: ${mimeType}.`);
  }
  return { mimeType, data: image.toString('base64') };
}

export async function fetchOmesVideoContext(channelId, video, dependencies = {}) {
  const videoContext = { transcript: '', thumbnail: null };
  if (!['private', 'unlisted', 'public'].includes(video.privacyStatus)) return videoContext;

  const getAuth = dependencies.getAuth || getChannelAuth;
  const makeYouTube = dependencies.makeYouTube || ((auth) => google.youtube({ version: 'v3', auth }));
  const fetchImage = dependencies.fetchImage || fetch;
  const auth = await getAuth(channelId, YOUTUBE_EDIT_SCOPE);
  const youtube = makeYouTube(auth);

  let captionsResponse;
  try {
    captionsResponse = await youtube.captions.list({
      part: ['snippet'],
      videoId: video.videoId
    });
  } catch (error) {
    if (!isCaptionNotReadyError(error)) throw error;
    console.warn(`YouTube captions are not ready for OMES video ${video.videoId}: ${error.message}`);
    captionsResponse = { data: { items: [] } };
  }
  const tracks = (captionsResponse.data.items || [])
    .filter((track) => track.snippet?.status === 'serving')
    .sort((left, right) => {
      const preferredLanguage = video.defaultAudioLanguage || video.defaultLanguage;
      const leftLanguageMatch = preferredLanguage && left.snippet?.language === preferredLanguage;
      const rightLanguageMatch = preferredLanguage && right.snippet?.language === preferredLanguage;
      if (leftLanguageMatch !== rightLanguageMatch) return Number(rightLanguageMatch) - Number(leftLanguageMatch);
      return Number(left.snippet?.trackKind === 'ASR') - Number(right.snippet?.trackKind === 'ASR');
    });
  const captionTrack = tracks[0];
  if (captionTrack) {
    try {
      const response = await youtube.captions.download(
        { id: captionTrack.id, tfmt: 'vtt' },
        { responseType: 'stream' }
      );
      videoContext.transcript = parseCaptionText((await readCaptionData(response.data)).toString('utf8'));
    } catch (error) {
      if (!isCaptionNotReadyError(error)) throw error;
      console.warn(`YouTube captions are not ready for OMES video ${video.videoId}: ${error.message}`);
    }
  }

  try {
    videoContext.thumbnail = await fetchThumbnailImage(video.thumbnailUrl, fetchImage);
  } catch (error) {
    console.warn(`YouTube thumbnail is unavailable for OMES video ${video.videoId}: ${error.message}`);
  }
  return videoContext;
}

export function hasCompletePublicMetadata(video) {
  return Boolean(video &&
    String(video.title || '').trim() &&
    String(video.description || '').trim() &&
    Array.isArray(video.tags) && video.tags.length > 0 &&
    video.privacyStatus === 'public');
}

function getYoutubeTagsLength(tags) {
  return tags.reduce((length, tag) =>
    length + Array.from(tag).length + (tag.includes(' ') ? 2 : 0), 0) + Math.max(0, tags.length - 1);
}

export function sanitizeYoutubeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const sanitized = [];
  const seen = new Set();
  for (const rawTag of tags) {
    if (typeof rawTag !== 'string') continue;
    const tag = rawTag
      .normalize('NFKC')
      .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const key = tag.toLocaleLowerCase();
    if (!tag || seen.has(key)) continue;
    const candidate = [...sanitized, tag];
    if (getYoutubeTagsLength(candidate) >= MAX_YOUTUBE_TAGS_LENGTH) continue;
    sanitized.push(tag);
    seen.add(key);
  }
  return sanitized;
}

export async function updateChannelVideoMetadata(channelId, video, metadata, dependencies = {}) {
  const getAuth = dependencies.getAuth || getChannelAuth;
  const makeYouTube = dependencies.makeYouTube || ((auth) => google.youtube({ version: 'v3', auth }));
  const auth = await getAuth(channelId, YOUTUBE_EDIT_SCOPE);
  const youtube = makeYouTube(auth);
  const status = { privacyStatus: 'public' };
  for (const field of ['selfDeclaredMadeForKids', 'embeddable', 'license', 'publicStatsViewable']) {
    if (video[field] !== undefined) status[field] = video[field];
  }
  await youtube.videos.update({
    part: ['snippet', 'status'],
    requestBody: {
      id: video.videoId,
      snippet: {
        title: metadata.title,
        description: metadata.description,
        tags: sanitizeYoutubeTags(metadata.tags),
        categoryId: video.categoryId || '22',
        ...(video.defaultLanguage ? { defaultLanguage: video.defaultLanguage } : {}),
        ...(video.defaultAudioLanguage ? { defaultAudioLanguage: video.defaultAudioLanguage } : {})
      },
      status
    }
  });
}

async function acquireOmesLock(channelId) {
  const now = new Date();
  const lockKey = `OMES_${channelId}`;
  try {
    const lock = await AutomationLock.findOneAndUpdate(
      { lockKey, expiresAt: { $lte: now } },
      { $set: { ownerChannelId: channelId, expiresAt: new Date(now.getTime() + OMES_LOCK_TTL_MS) } },
      { upsert: true, new: true, runValidators: true }
    );
    return Boolean(lock && lock.ownerChannelId === channelId);
  } catch (error) {
    if (error.code === 11000) return false;
    throw error;
  }
}

async function releaseOmesLock(channelId) {
  await AutomationLock.deleteOne({ lockKey: `OMES_${channelId}`, ownerChannelId: channelId });
}

export async function optimizeAndPublishLatestVideo(channelId, overrides = {}) {
  const dependencies = {
    findProfile: async () => ChannelProfile.findOne({ channelId }).lean(),
    fetchHistory: getChannelVideosHistory,
    fetchVideoContext: fetchOmesVideoContext,
    generateMetadata: generateOmesMetadata,
    updateVideo: updateChannelVideoMetadata,
    acquireLock: acquireOmesLock,
    releaseLock: releaseOmesLock,
    saveProfile: async (runAt, videoId) => ChannelProfile.findOneAndUpdate(
      { channelId },
      { $set: {
        'automation.omes.lastOmesRunAt': runAt,
        'automation.omes.lastOptimizedVideoId': videoId
      } },
      { new: true, runValidators: true }
    ),
    saveAudit: (record) => OmesAuditLog.create(record),
    saveVideoLog: (video, metadata) => VideoLog.findOneAndUpdate(
      { channelId, videoId: video.videoId },
      {
        $set: {
          title: metadata.title,
          tags: metadata.tags,
          privacyStatus: 'public',
          views: video.views,
          likes: video.likes,
          publishedAt: video.publishedAt ? new Date(video.publishedAt) : new Date()
        },
        $setOnInsert: { hook: '', script: '', visualMediaIds: [] }
      },
      { upsert: true, new: true, runValidators: true }
    ),
    pruneLogs: () => pruneChannelLogs(channelId),
    ...overrides
  };
  const profile = await dependencies.findProfile(channelId);
  if (!profile) {
    const error = new Error(`Channel profile not found for ${channelId}.`);
    error.status = 404;
    throw error;
  }
  if (!await dependencies.acquireLock(channelId)) {
    return { skipped: true, reason: 'An OMES optimization is already running for this channel.' };
  }

  try {
    const history = await dependencies.fetchHistory(channelId, 26);
    const latestVideo = history[0];
    if (!latestVideo) {
      await dependencies.saveProfile(new Date(), profile.automation?.omes?.lastOptimizedVideoId || null);
      return { skipped: true, reason: 'No uploaded YouTube videos were found for this channel.' };
    }
    if (profile.automation?.omes?.lastOptimizedVideoId === latestVideo.videoId &&
        hasCompletePublicMetadata(latestVideo)) {
      await dependencies.saveProfile(new Date(), latestVideo.videoId);
      return {
        skipped: true,
        reason: 'The latest video is already optimized and public.',
        videoId: latestVideo.videoId,
        title: latestVideo.title
      };
    }

    const videoContext = await dependencies.fetchVideoContext(channelId, latestVideo);
    const metadata = await dependencies.generateMetadata(latestVideo, history, profile, videoContext);
    await dependencies.updateVideo(channelId, latestVideo, metadata);
    const runAt = new Date();
    await dependencies.saveAudit({
      channelId,
      videoId: latestVideo.videoId,
      beforeTitle: latestVideo.title,
      afterTitle: metadata.title,
      beforeTagCount: latestVideo.tags?.length || 0,
      afterTagCount: metadata.tags.length,
      privacyBefore: latestVideo.privacyStatus || '',
      privacyAfter: 'public',
      optimizedAt: runAt
    });
    await dependencies.saveProfile(runAt, latestVideo.videoId);
    await dependencies.saveVideoLog(latestVideo, metadata);
    await dependencies.pruneLogs();
    return {
      skipped: false,
      videoId: latestVideo.videoId,
      beforeTitle: latestVideo.title,
      title: metadata.title,
      privacyStatus: 'public',
      optimizedAt: runAt
    };
  } finally {
    await dependencies.releaseLock(channelId);
  }
}

export function buildShortUploadRequest(metadata, privacyStatus) {
  if (!['private', 'unlisted', 'public'].includes(privacyStatus)) {
    throw new Error(`Unsupported YouTube privacy status: ${privacyStatus}.`);
  }
  return {
    part: ['snippet', 'status'],
    requestBody: {
      snippet: {
        title: metadata.title,
        description: metadata.description,
        tags: sanitizeYoutubeTags(metadata.tags),
        categoryId: '22'
      },
      status: { privacyStatus, selfDeclaredMadeForKids: false }
    }
  };
}

export async function uploadShort(channelId, filePath, metadata, privacyStatus) {
  const auth = await getChannelAuth(channelId, YOUTUBE_UPLOAD_SCOPE);
  const youtube = google.youtube({ version: 'v3', auth });
  const response = await youtube.videos.insert({
    ...buildShortUploadRequest(metadata, privacyStatus),
    media: { body: (await import('node:fs')).createReadStream(filePath) }
  });
  if (!response.data.id) throw new Error('YouTube upload completed without returning a video ID.');
  return response.data.id;
}

export async function channelCredentialExists(channelId) {
  return Boolean(await YouTubeCredential.exists({ channelId }));
}
