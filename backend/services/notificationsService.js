import ChannelProfile from '../models/ChannelProfile.js';
import InstagramAccount from '../models/InstagramAccount.js';
import InstagramReel from '../models/InstagramReel.js';
import VideoLog from '../models/VideoLog.js';
import YouTubeCredential from '../models/YouTubeCredential.js';

const IST_TIME_ZONE = 'Asia/Kolkata';
const MISSED_SLOT_GRACE_MS = 15 * 60 * 1000;
const ALERT_RETENTION_MS = 24 * 60 * 60 * 1000;

function getIstSchedule(date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: IST_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);
  const value = (type) => parts.find((part) => part.type === type)?.value;
  return {
    date: `${value('year')}-${value('month')}-${value('day')}`,
    time: `${value('hour')}:${value('minute')}`
  };
}

function addIstDays(date, days) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function toIstDateTime(date, time) {
  return new Date(`${date}T${time}:00+05:30`);
}

function formatIstTimestamp(value) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return 'Time unavailable';
  return `${new Intl.DateTimeFormat('en-IN', {
    timeZone: IST_TIME_ZONE,
    dateStyle: 'medium',
    timeStyle: 'short'
  }).format(date)} IST`;
}

function nextScheduleAt(times, now) {
  const validTimes = [...new Set(times || [])].filter((time) =>
    typeof time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)
  ).sort();
  if (!validTimes.length) return null;

  const current = getIstSchedule(now);
  const nextToday = validTimes.find((time) => time > current.time);
  const nextDate = nextToday ? current.date : addIstDays(current.date, 1);
  return toIstDateTime(nextDate, nextToday || validTimes[0]).toISOString();
}

function translateError(rawError, platform) {
  const error = String(rawError || '').toLowerCase();
  if (/channel profile missing/.test(error)) {
    return 'Channel profile missing hai; channel setup complete karke schedule enable karein.';
  }
  if (/schedule time missing|no schedule time/.test(error)) {
    return `${platform} schedule ka IST time set nahi hai; settings mein slot configure karein.`;
  }
  if (/publish queued/.test(error)) {
    return 'Publish queue mein wait kar raha hai; next attempt automatically monitor hoga.';
  }
  if (/publish processing/.test(error)) {
    return 'Video publish process mein hai; worker ke finish hone ka wait karein.';
  }
  if (/missed schedule|slot missed/.test(error)) {
    return 'Scheduled slot miss ho gaya; automation aur queue check karein.';
  }
  if (/search queries.*quota|quota.*search|quota exceeded/.test(error)) {
    return 'YouTube ki daily Search API quota khatam; upload retry queue mein hai.';
  }
  if (/invalid_grant|refresh token|oauth|unauthorized|token expired/.test(error)) {
    return `${platform} connection expire hui; account reconnect karein.`;
  }
  if (/gemini.*503|503.*gemini|service unavailable|resource_exhausted/.test(error)) {
    return 'Gemini abhi busy ya quota-limited hai; automatic retry chalega.';
  }
  if (/gemini.*400|400.*gemini|api_key_invalid|invalid api key|api key not valid|failed_precondition/.test(error)) {
    return 'Gemini API key ya project configuration mein issue hai; settings check karein.';
  }
  if (/ffmpeg|render.*timeout|timed out|timeout/.test(error)) {
    return 'Video render timeout hua; upload complete nahi hua.';
  }
  if (/generated short failed validation|failed validation/.test(error)) {
    return 'Generated script quality checks pass nahi hui; content retry hoga.';
  }
  if (/aborted|render lock|worker lock/.test(error)) {
    return 'Publish worker interrupt hua; queued run dobara try hoga.';
  }
  if (/quota|rate limit/.test(error)) {
    return `${platform} API quota ya rate limit hit hui; retry status check karein.`;
  }
  return 'Publish process fail hua; channel connection aur pipeline status check karein.';
}

function buildMessage(name, platform, rawError, timestamp, retryCount) {
  return `${name} · ${formatIstTimestamp(timestamp)} · Retry ${retryCount}: ${translateError(rawError, platform)}`;
}

function getYoutubeSchedule(profile) {
  const automation = profile?.automation || {};
  const omes = automation.omes;
  if (omes?.enabled === true) {
    return {
      mode: 'omes',
      enabled: true,
      time: typeof omes.publishTimeIst === 'string' ? omes.publishTimeIst : '11:00',
      frequency: omes.frequency || 'daily',
      lastOmesRunAt: omes.lastOmesRunAt
    };
  }
  const { scheduleHourIST: hour, scheduleMinuteIST: minute } = automation;
  const fallback = Number.isInteger(hour) && Number.isInteger(minute)
    ? `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
    : '16:00';
  return {
    mode: 'auto-upload',
    enabled: profile ? profile.autoPublishEnabled !== false : false,
    time: profile?.publishTimeIst || fallback,
    frequency: 'daily',
    lastOmesRunAt: null
  };
}

function makeHealthRow({
  id, platform, name, status, publishStatus, slotStatus, lastUploadAt,
  nextScheduledAt: nextAt, message = '', timestamp = null, retryCount = 0,
  slotDate = '', rawError = ''
}) {
  const alertId = status === 'healthy'
    ? null
    : `${id}:${slotStatus}:${slotDate}:${String(rawError || message).trim().toLowerCase()}`;
  return {
    id,
    platform,
    name,
    status,
    publishStatus,
    slotStatus,
    lastUploadAt: lastUploadAt ? new Date(lastUploadAt).toISOString() : null,
    nextScheduledAt: nextAt,
    message,
    errorMessage: rawError,
    timestamp: timestamp ? new Date(timestamp).toISOString() : null,
    retryCount,
    alertId
  };
}

function buildYoutubeHealth(credential, profile, latestVideo, now) {
  const id = `youtube:${credential.channelId}`;
  const name = credential.channelTitle || credential.channelId;
  if (!profile) {
    const message = buildMessage(name, 'YouTube', 'channel profile missing', credential.createdAt || now, 0);
    return makeHealthRow({
      id, platform: 'youtube', name, status: 'error', publishStatus: 'failed',
      slotStatus: 'missed', lastUploadAt: latestVideo?.publishedAt || null,
      message, timestamp: credential.createdAt || now, rawError: 'channel profile missing'
    });
  }

  const schedule = getYoutubeSchedule(profile);
  const current = getIstSchedule(now);
  let nextAt = schedule.enabled ? nextScheduleAt([schedule.time], now) : null;
  if (schedule.enabled && schedule.mode === 'omes' && schedule.frequency === 'alternate' && schedule.lastOmesRunAt) {
    const earliestNextRun = new Date(new Date(schedule.lastOmesRunAt).getTime() + 44 * 60 * 60 * 1000);
    while (nextAt && new Date(nextAt) < earliestNextRun) {
      nextAt = new Date(new Date(nextAt).getTime() + 24 * 60 * 60 * 1000).toISOString();
    }
  }

  const run = profile.automation?.lastRun || {};
  const runMatchesMode = run.source === 'scheduled' && run.mode === schedule.mode;
  const runDate = run.scheduledDateIst || '';
  const lastAutoDate = profile.lastAutoPublishedDateIst || '';
  const lastOmesDate = schedule.lastOmesRunAt ? getIstSchedule(new Date(schedule.lastOmesRunAt)).date : '';
  const currentSlotPublished = schedule.mode === 'omes'
    ? lastOmesDate === current.date
    : lastAutoDate === current.date;
  const runFinishedAt = run.finishedAt || run.startedAt;
  const runIsResolvedByLaterUpload = latestVideo?.publishedAt && runFinishedAt &&
    new Date(latestVideo.publishedAt) > new Date(runFinishedAt);
  const runIsActive = runMatchesMode && ['queued', 'running'].includes(run.status);
  const runIsFailed = run.status === 'failed' && !runIsResolvedByLaterUpload;
  const runCompletedToday = runMatchesMode && run.status === 'completed' && runDate === current.date;
  const scheduledAt = run.scheduledDateIst && run.scheduledTimeIst
    ? toIstDateTime(run.scheduledDateIst, run.scheduledTimeIst)
    : null;
  const runTimestamp = ['queued', 'running'].includes(run.status)
    ? scheduledAt || run.startedAt || profile.updatedAt || now
    : run.finishedAt || run.startedAt || profile.updatedAt || now;
  let slotStatus = schedule.enabled ? 'upcoming' : 'disabled';
  let status = 'healthy';
  let publishStatus = latestVideo ? 'published' : 'none';
  let message = schedule.enabled ? `Next scheduled slot: ${formatIstTimestamp(nextAt)}.` : 'Automatic publishing is disabled.';
  let timestamp = latestVideo?.publishedAt || null;
  let retryCount = 0;
  let rawError = '';
  let slotDate = current.date;

  if (runIsActive) {
    retryCount = Number.isInteger(run.retryCount) ? run.retryCount : 0;
    rawError = run.reason || 'publish queued';
    slotDate = runDate || current.date;
    timestamp = runTimestamp;
    status = 'warning';
    publishStatus = run.status === 'running' ? 'publishing' : retryCount ? 'retrying' : 'queued';
    slotStatus = retryCount ? 'retrying' : 'queued';
    message = buildMessage(name, 'YouTube', rawError, timestamp, retryCount);
  } else if (runIsFailed) {
    retryCount = Number.isInteger(run.retryCount) ? run.retryCount : 0;
    rawError = run.reason || 'publish failed';
    slotDate = runDate || current.date;
    timestamp = runTimestamp;
    status = 'error';
    publishStatus = 'failed';
    slotStatus = run.source === 'scheduled' ? 'missed' : schedule.enabled ? 'upcoming' : 'disabled';
    message = buildMessage(name, 'YouTube', rawError, timestamp, retryCount);
  } else if (runCompletedToday || currentSlotPublished) {
    publishStatus = 'published';
    slotStatus = 'published';
    timestamp = latestVideo?.publishedAt || run.finishedAt || schedule.lastOmesRunAt || now;
    message = `${name} · ${formatIstTimestamp(timestamp)} · Retry 0: Scheduled publish complete.`;
  } else if (schedule.enabled && schedule.time <= current.time) {
    const scheduledAt = toIstDateTime(current.date, schedule.time);
    if (now.getTime() - scheduledAt.getTime() >= MISSED_SLOT_GRACE_MS) {
      rawError = 'missed schedule slot';
      timestamp = scheduledAt;
      status = 'error';
      publishStatus = 'missed';
      slotStatus = 'missed';
      message = buildMessage(name, 'YouTube', rawError, timestamp, 0);
    } else {
      status = 'warning';
      publishStatus = 'queued';
      slotStatus = 'queued';
      timestamp = scheduledAt;
      message = buildMessage(name, 'YouTube', 'publish queued', timestamp, 0);
    }
  }

  return makeHealthRow({
    id, platform: 'youtube', name, status, publishStatus, slotStatus,
    lastUploadAt: latestVideo?.publishedAt || null, nextScheduledAt: nextAt,
    message, timestamp, retryCount, slotDate, rawError
  });
}

function buildInstagramHealth(account, latestReel, now) {
  const id = `instagram:${account.instagramAccountId}`;
  const name = account.username ? `@${account.username}` : account.instagramAccountId;
  const current = getIstSchedule(now);
  const times = [...new Set(account.scheduleTimesIst || [])]
    .filter((time) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))
    .sort();
  const nextAt = account.enabled ? nextScheduleAt(times, now) : null;
  let status = 'healthy';
  let publishStatus = latestReel?.status || 'none';
  let slotStatus = account.enabled ? 'upcoming' : 'disabled';
  let message = account.enabled
    ? times.length ? `Next scheduled slot: ${formatIstTimestamp(nextAt)}.` : 'Enabled account has no schedule time configured.'
    : 'Instagram scheduling is disabled.';
  let timestamp = latestReel?.updatedAt || latestReel?.createdAt || null;
  let retryCount = 0;
  let rawError = '';
  let slotDate = current.date;

  if (latestReel?.status === 'failed') {
    rawError = latestReel.error || 'Instagram publish failed';
    status = 'error';
    slotStatus = 'missed';
    publishStatus = 'failed';
    timestamp = latestReel.updatedAt || latestReel.createdAt;
    message = buildMessage(name, 'Instagram', rawError, timestamp, retryCount);
  } else if (['optimizing', 'publishing'].includes(latestReel?.status)) {
    status = 'warning';
    slotStatus = 'retrying';
    publishStatus = latestReel.status;
    rawError = 'publish processing';
    message = buildMessage(name, 'Instagram', rawError, timestamp || now, retryCount);
  } else if (account.enabled && !times.length) {
    status = 'warning';
    slotStatus = 'missed';
    rawError = 'missed schedule slot';
    timestamp = account.updatedAt || now;
    message = buildMessage(name, 'Instagram', 'schedule time missing', timestamp, retryCount);
  } else if (account.enabled) {
    const dueTimes = times.filter((time) => time <= current.time);
    const lastProcessedTime = account.lastScheduledDateIst === current.date
      ? account.lastScheduledTimeIst || ''
      : '';
    const unprocessedTime = dueTimes.find((time) => !lastProcessedTime || time > lastProcessedTime);
    const slotTime = unprocessedTime || (
      lastProcessedTime && dueTimes.includes(lastProcessedTime) ? lastProcessedTime : ''
    );

    if (slotTime) {
      const scheduledAt = toIstDateTime(current.date, slotTime);
      slotDate = current.date;
      const leaseActive = account.schedulerLeaseExpiresAt &&
        new Date(account.schedulerLeaseExpiresAt) > now;
      const latestPublishAfterSlot = latestReel?.status === 'published' &&
        latestReel.publishedAt && new Date(latestReel.publishedAt) >= scheduledAt;
      if (latestPublishAfterSlot) {
        slotStatus = 'published';
        publishStatus = 'published';
        timestamp = latestReel.publishedAt;
        message = `${name} · ${formatIstTimestamp(timestamp)} · Retry 0: Scheduled publish complete.`;
      } else if (leaseActive || now.getTime() - scheduledAt.getTime() < MISSED_SLOT_GRACE_MS) {
        status = 'warning';
        slotStatus = leaseActive ? 'retrying' : 'queued';
        publishStatus = latestReel?.status || 'queued';
        rawError = leaseActive ? 'publish processing' : 'publish queued';
        timestamp = latestReel?.updatedAt || scheduledAt;
        message = buildMessage(name, 'Instagram', rawError, timestamp, retryCount);
      } else {
        status = 'error';
        slotStatus = 'missed';
        publishStatus = latestReel?.status || 'missed';
        rawError = 'missed schedule slot';
        timestamp = scheduledAt;
        message = buildMessage(name, 'Instagram', rawError, timestamp, retryCount);
      }
    } else if (lastProcessedTime && dueTimes.includes(lastProcessedTime)) {
      const scheduledAt = toIstDateTime(current.date, lastProcessedTime);
      if (latestReel?.status === 'published' && latestReel.publishedAt &&
          new Date(latestReel.publishedAt) >= scheduledAt) {
        slotStatus = 'published';
        publishStatus = 'published';
        timestamp = latestReel.publishedAt;
        message = `${name} · ${formatIstTimestamp(timestamp)} · Retry 0: Scheduled publish complete.`;
      } else if (now.getTime() - scheduledAt.getTime() >= MISSED_SLOT_GRACE_MS) {
        status = 'error';
        slotStatus = 'missed';
        publishStatus = latestReel?.status || 'missed';
        rawError = 'missed schedule slot';
        timestamp = scheduledAt;
        message = buildMessage(name, 'Instagram', rawError, timestamp, retryCount);
      }
    }
  }

  return makeHealthRow({
    id, platform: 'instagram', name, status, publishStatus, slotStatus,
    lastUploadAt: latestReel?.publishedAt || null, nextScheduledAt: nextAt,
    message, timestamp, retryCount, slotDate, rawError
  });
}

function expireOldAlert(channel, now) {
  if (channel.status === 'healthy') return channel;
  const timestamp = channel.timestamp ? new Date(channel.timestamp).getTime() : Number.NaN;
  if (Number.isFinite(timestamp) && now.getTime() - timestamp < ALERT_RETENTION_MS) return channel;
  return {
    ...channel,
    status: 'expired',
    publishStatus: 'no recent alert',
    slotStatus: channel.nextScheduledAt ? 'upcoming' : 'disabled',
    message: '',
    errorMessage: '',
    timestamp: null,
    retryCount: 0,
    alertId: null
  };
}

export function buildNotificationsSummary({
  youtubeChannels = [], profiles = [], youtubeVideos = [],
  instagramAccounts = [], instagramReels = [], now = new Date()
} = {}) {
  const profilesByChannel = new Map(profiles.map((profile) => [profile.channelId, profile]));
  const videosByChannel = new Map(youtubeVideos.map((video) => [video._id || video.channelId, video]));
  const reelsByAccount = new Map(instagramReels.map((reel) => [String(reel._id || reel.accountId), reel]));
  const channels = [
    ...youtubeChannels.map((credential) => buildYoutubeHealth(
      credential,
      profilesByChannel.get(credential.channelId),
      videosByChannel.get(credential.channelId),
      now
    )),
    ...instagramAccounts.map((account) => buildInstagramHealth(
      account,
      reelsByAccount.get(String(account._id)),
      now
    ))
  ].map((channel) => expireOldAlert(channel, now));

  const issues = channels.filter((channel) => ['warning', 'error'].includes(channel.status))
    .sort((left, right) => {
      if (left.status !== right.status) return left.status === 'error' ? -1 : 1;
      return new Date(right.timestamp || 0).getTime() - new Date(left.timestamp || 0).getTime();
    });
  const nextScheduled = channels.filter((channel) => channel.nextScheduledAt)
    .sort((left, right) => new Date(left.nextScheduledAt).getTime() - new Date(right.nextScheduledAt).getTime())[0];
  const expiredCount = channels.filter((channel) => channel.status === 'expired').length;
  const overallSummary = issues.length
    ? [
      `${issues.length} channel(s) par attention chahiye; ${channels.filter((channel) => channel.status === 'error').length} error/missed hain.`,
      issues[0].message
    ]
    : expiredCount
      ? [
        `${expiredCount} purane alert(s) 24 ghante baad notifications se hata diye gaye.`,
        'Sirf alert details expire hui hain; upload aur channel history safe hai.'
      ]
    : [
      'System normal hai; connected channels mein koi active error ya missed slot nahi.',
      nextScheduled
        ? `Next publish slot: ${nextScheduled.name} · ${formatIstTimestamp(nextScheduled.nextScheduledAt)}.`
        : 'Koi active publishing schedule configured nahi hai.'
    ];

  const recentErrors = issues.map((channel) => ({
    id: channel.alertId,
    channelId: channel.id,
    channelName: channel.name,
    platform: channel.platform,
    status: channel.status,
    message: channel.message,
    errorMessage: channel.errorMessage,
    timestamp: channel.timestamp,
    retryCount: channel.retryCount
  })).slice(0, 50);

  return {
    generatedAt: now.toISOString(),
    overallSummary,
    alertCount: issues.length,
    channels,
    recentErrors
  };
}

export async function getNotificationsSummary({ now = new Date() } = {}) {
  const youtubeChannels = await YouTubeCredential.find({})
    .select('channelId channelTitle createdAt').sort({ channelTitle: 1 }).lean();
  const channelIds = youtubeChannels.map((channel) => channel.channelId);
  const instagramAccounts = await InstagramAccount.find({})
    .select('instagramAccountId username scheduleTimesIst enabled lastScheduledDateIst lastScheduledTimeIst schedulerLeaseExpiresAt updatedAt createdAt')
    .sort({ username: 1 }).lean();
  const accountIds = instagramAccounts.map((account) => account._id);
  const [profiles, youtubeVideos, instagramReels] = await Promise.all([
    channelIds.length ? ChannelProfile.find({ channelId: { $in: channelIds } }).lean() : [],
    channelIds.length ? VideoLog.aggregate([
      { $match: { channelId: { $in: channelIds } } },
      { $sort: { publishedAt: -1 } },
      { $group: {
        _id: '$channelId',
        videoId: { $first: '$videoId' },
        title: { $first: '$title' },
        publishedAt: { $first: '$publishedAt' }
      } }
    ]) : [],
    accountIds.length ? InstagramReel.aggregate([
      { $match: { accountId: { $in: accountIds } } },
      { $sort: { createdAt: -1 } },
      { $group: {
        _id: '$accountId',
        status: { $first: '$status' },
        error: { $first: '$error' },
        publishedAt: { $first: '$publishedAt' },
        createdAt: { $first: '$createdAt' },
        updatedAt: { $first: '$updatedAt' }
      } }
    ]) : []
  ]);
  return buildNotificationsSummary({ youtubeChannels, profiles, youtubeVideos, instagramAccounts, instagramReels, now });
}
