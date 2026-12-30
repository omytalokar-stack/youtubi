import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveBinary as resolveYtDlpBinary } from '@involvex/yt-dlp';
import ffprobeInstaller from '@ffprobe-installer/ffprobe';
import ffmpegStaticPath from 'ffmpeg-static';
import ClipBridgeJob from '../models/ClipBridgeJob.js';
import InstagramAccount from '../models/InstagramAccount.js';
import ChannelProfile from '../models/ChannelProfile.js';
import {
  fetchOmesVideoContext, getChannelVideosHistory
} from './youtubeService.js';
import { createGeminiClient, GEMINI_TEXT_MODELS, withGeminiModels } from './geminiApiKeys.js';

const execFileAsync = promisify(execFile);
const BUNDLED_TOOLS = {
  ytDlp: resolveYtDlpBinary().path || 'yt-dlp',
  ffmpeg: ffmpegStaticPath || 'ffmpeg',
  ffprobe: ffprobeInstaller.path || 'ffprobe'
};
const DEFAULT_TOOL_COMMANDS = { ytDlp: 'yt-dlp', ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
const MIN_CLIP_SECONDS = 15;
const MAX_CLIP_SECONDS = 30;
const ACTIVE_STATUSES = ['queued', 'downloading', 'analyzing', 'rendering'];
const TEMP_DIRECTORY = path.resolve(
  process.env.CLIP_BRIDGE_TEMP_DIRECTORY || path.join(process.cwd(), 'clip-pulse-temp')
);
const DUPLICATE_COOLDOWN_DAYS = Math.max(1, Number(process.env.CLIP_BRIDGE_DUPLICATE_COOLDOWN_DAYS) || 30);

export function resolveClipBridgeTools(environment = process.env) {
  const resolveTool = (value, key) => {
    const override = String(value || '').trim();
    const isDefaultCommand = !/[\\/]/.test(override) &&
      override.replace(/\.exe$/i, '').toLowerCase() === DEFAULT_TOOL_COMMANDS[key];
    return !override || (isDefaultCommand && path.isAbsolute(BUNDLED_TOOLS[key]))
      ? BUNDLED_TOOLS[key]
      : override;
  };
  return {
    ytDlp: resolveTool(environment.YT_DLP_PATH, 'ytDlp'),
    ffmpeg: resolveTool(environment.FFMPEG_PATH, 'ffmpeg'),
    ffprobe: resolveTool(environment.FFPROBE_PATH, 'ffprobe')
  };
}

function parseJson(text) {
  const cleaned = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JSON.parse(cleaned);
}

function clamp(value, minimum, maximum) {
  return Math.min(Math.max(value, minimum), maximum);
}

function exactErrorMessage(error, stage) {
  const stderr = String(error?.stderr || '').trim();
  const detail = stderr || String(error?.message || error || 'Unknown failure').trim();
  const labels = {
    downloading: 'yt-dlp/download',
    analyzing: 'Gemini/audio analysis',
    rendering: 'FFmpeg',
    staging: 'Instagram OMES handoff'
  };
  return `${labels[stage] || 'ClipPulse'}: ${detail}`;
}

export function validateHookSegment(result, videoDuration, requestedDuration = 20) {
  const start = Number(result?.start_sec);
  const end = Number(result?.end_sec);
  const duration = Number(videoDuration);
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(duration) ||
      duration < MIN_CLIP_SECONDS || start < 0 || end <= start || end > duration ||
      end - start < MIN_CLIP_SECONDS || end - start > MAX_CLIP_SECONDS) {
    return null;
  }
  const target = clamp(Number(requestedDuration) || 20, MIN_CLIP_SECONDS, MAX_CLIP_SECONDS);
  if (duration < target) return null;
  const midpoint = (start + end) / 2;
  const adjustedStart = clamp(midpoint - target / 2, 0, duration - target);
  return { start_sec: Number(adjustedStart.toFixed(2)), end_sec: Number((adjustedStart + target).toFixed(2)) };
}

export function selectPeakEnergySegment(pcm, videoDuration, requestedDuration = 20) {
  const duration = Number(videoDuration);
  const target = clamp(Number(requestedDuration) || 20, MIN_CLIP_SECONDS, MAX_CLIP_SECONDS);
  if (!Buffer.isBuffer(pcm) || pcm.length < 2 || !Number.isFinite(duration) || duration < target) {
    throw new Error('The source video is shorter than the selected clip length or has no usable audio.');
  }
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
  const samplesPerWindow = 4000;
  let peakWindow = 0;
  let peakEnergy = -1;
  for (let offset = 0, window = 0; offset < samples.length; offset += samplesPerWindow, window += 1) {
    const end = Math.min(samples.length, offset + samplesPerWindow);
    let sum = 0;
    for (let index = offset; index < end; index += 1) sum += samples[index] * samples[index];
    const energy = sum / Math.max(1, end - offset);
    if (energy > peakEnergy) {
      peakEnergy = energy;
      peakWindow = window;
    }
  }
  const peakTime = peakWindow * 0.5 + 0.25;
  const start = clamp(peakTime - target / 2, 0, duration - target);
  return { start_sec: Number(start.toFixed(2)), end_sec: Number((start + target).toFixed(2)) };
}

export function buildYoutubeUrl(videoId) {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}

function cleanHashtags(values) {
  return [...new Set((values || [])
    .map((tag) => String(tag).trim().replace(/^#/, '').replace(/\s+/g, ''))
    .filter((tag) => /^[\p{L}\p{N}_]+$/u.test(tag)))].slice(0, 8);
}

function makeCaption({ platform, hook, videoTitle, youtubeUrl, hashtags, channelProfile }) {
  const language = channelProfile?.language || 'Hindi';
  const topic = channelProfile?.niche || videoTitle;
  const lead = hook || videoTitle;
  const cta = 'Poora song YouTube par sunein — link bio/caption mein';
  const tags = cleanHashtags(hashtags);
  const fallbackTags = cleanHashtags([topic, 'HindiMusic', 'IndianMusic', 'ReelsIndia', 'YouTubeMusic']);
  const hashtagLine = [...tags, ...fallbackTags].slice(0, 8).map((tag) => `#${tag}`).join(' ');
  const common = `${lead}\n\n${cta}\n${youtubeUrl}\n\n${hashtagLine}`;
  return `${platform === 'Facebook' ? '🎶 ' : ''}${common}${language ? '' : ''}`;
}

export function buildFallbackCaptionPackage({ hook, videoTitle, youtubeUrl, hashtags, channelProfile }) {
  return {
    ig_caption: makeCaption({ platform: 'Instagram', hook, videoTitle, youtubeUrl, hashtags, channelProfile }),
    fb_caption: makeCaption({ platform: 'Facebook', hook, videoTitle, youtubeUrl, hashtags, channelProfile })
  };
}

export function summarizeClipHistory(records) {
  const clips = Array.isArray(records) ? records : [];
  const latest = clips.reduce((date, clip) => {
    const createdAt = clip.created_at ? new Date(clip.created_at) : null;
    return createdAt && !Number.isNaN(createdAt.getTime()) && (!date || createdAt > date) ? createdAt : date;
  }, null);
  return {
    total_clips: clips.length,
    staged_to_omes: clips.filter((clip) => clip.status === 'staged_to_omes').length,
    failed_clips: clips.filter((clip) => clip.status === 'failed').length,
    last_clip_at: latest
  };
}

async function downloadVideo(videoId, sourcePath) {
  const url = buildYoutubeUrl(videoId);
  const tools = resolveClipBridgeTools();
  await execFileAsync(tools.ytDlp, buildYtDlpArguments(url, sourcePath, tools), {
    timeout: 15 * 60 * 1000, maxBuffer: 8 * 1024 * 1024
  });
}

export function buildYtDlpArguments(url, sourcePath, tools = resolveClipBridgeTools()) {
  return [
    '--no-playlist',
    '--js-runtimes', `node:${process.execPath}`,
    '--format', 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best',
    '--merge-output-format', 'mp4',
    '--ffmpeg-location', tools.ffmpeg,
    '--output', sourcePath,
    url
  ];
}

async function getVideoDuration(sourcePath) {
  const { stdout } = await execFileAsync(resolveClipBridgeTools().ffprobe, [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', sourcePath
  ], { timeout: 30_000, maxBuffer: 1024 * 1024 });
  const duration = Number(stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Could not read the downloaded video duration.');
  return duration;
}

async function extractAnalysisAudio(sourcePath, audioPath, pcmPath) {
  const ffmpeg = resolveClipBridgeTools().ffmpeg;
  await execFileAsync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', sourcePath,
    '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', audioPath
  ], { timeout: 5 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 });
  await execFileAsync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', sourcePath,
    '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', pcmPath
  ], { timeout: 5 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 });
}

async function analyzeHook({ audioPath, video, videoDuration, requestedDuration, transcript }) {
  const prompt = `Analyze this song/video audio and find its single strongest attention-grabbing hook or chorus.
Video title: ${video.title}
Video description: ${String(video.description || '').slice(0, 1800)}
Tags: ${(video.tags || []).slice(0, 25).join(', ')}
Transcript (if available): ${String(transcript || '').slice(0, 9000)}
Total audio duration: ${videoDuration.toFixed(2)} seconds.
Choose an exact ${requestedDuration}-second segment (valid range 15-30 seconds) that begins at start_sec and ends at end_sec.
Prefer a memorable chorus, lyric, vocal entry, or energetic musical moment. Do not invent lyrics.
Return only JSON: {"start_sec": number, "end_sec": number, "hook_line": "short truthful opening overlay"}.`;
  const result = await withGeminiModels(GEMINI_TEXT_MODELS, async (apiKey, model) => {
    const ai = createGeminiClient(apiKey);
    let uploaded;
    try {
      uploaded = await ai.files.upload({
        file: audioPath,
        config: { mimeType: 'audio/mpeg' }
      });
      if (!uploaded?.uri) throw new Error('Gemini did not return an audio file URI.');
      const generated = await ai.models.generateContent({
        model,
        contents: [
          { fileData: { fileUri: uploaded.uri, mimeType: uploaded.mimeType || 'audio/mpeg' } },
          prompt
        ],
        config: { responseMimeType: 'application/json', temperature: 0.25 }
      });
      return generated.text || '';
    } finally {
      if (uploaded?.name) {
        try {
          await ai.files.delete({ name: uploaded.name });
        } catch (error) {
          console.warn(`Could not delete temporary Gemini audio ${uploaded.name}: ${error.message}`);
        }
      }
    }
  });
  return parseJson(result);
}

function normalizeCaptionPackage(result, context) {
  const fallback = buildFallbackCaptionPackage(context);
  const addRequiredDetails = (caption, fallbackCaption) => {
    let text = String(caption || '').trim();
    if (!text) text = fallbackCaption;
    if (!text.includes(context.youtubeUrl)) text = `${text}\n${context.youtubeUrl}`;
    if (!/poora song youtube par sunein/i.test(text)) {
      text = `${text}\nPoora song YouTube par sunein — link bio/caption mein`;
    }
    const tags = cleanHashtags(context.hashtags);
    if (!/#\p{L}/u.test(text)) {
      text = `${text}\n${tags.slice(0, 8).map((tag) => `#${tag}`).join(' ')}`;
    }
    return text.length > 2200 ? fallbackCaption : text;
  };
  return {
    ig_caption: addRequiredDetails(result?.ig_caption, fallback.ig_caption),
    fb_caption: addRequiredDetails(result?.fb_caption, fallback.fb_caption)
  };
}

async function generateCaptions(context) {
  const fallback = buildFallbackCaptionPackage(context);
  const prompt = `Create distinct, emotional, truthful ready-to-post Instagram Reels and Facebook Reels captions that bring viewers to the full song.
Channel niche: ${context.channelProfile?.niche || 'music'}
Channel language: ${context.channelProfile?.language || 'Hindi'}
Channel voice: ${context.channelProfile?.toneAndStyle || 'warm and expressive'}
Channel DNA tags: ${(context.hashtags || []).join(', ')}
Title: ${context.videoTitle}
Hook: ${context.hook}
Full song URL (include exactly): ${context.youtubeUrl}
Include this clear CTA verbatim: "Poora song YouTube par sunein — link bio/caption mein"
Use 5-8 relevant, channel-aligned hashtags.
Return only JSON: {"ig_caption":"...","fb_caption":"..."}.`;
  try {
    const response = await withGeminiModels(GEMINI_TEXT_MODELS, async (apiKey, model) => {
      const ai = createGeminiClient(apiKey);
      const generated = await ai.models.generateContent({
        model, contents: prompt,
        config: { responseMimeType: 'application/json', temperature: 0.7 }
      });
      return generated.text || '';
    });
    return normalizeCaptionPackage(parseJson(response), context);
  } catch (error) {
    console.warn(`ClipPulse caption generation used channel-DNA fallback: ${error.message}`);
    return fallback;
  }
}

async function renderClip({ sourcePath, outputPath, textPath, start, duration }) {
  const hookTextPath = textPath.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '$1\\:').replace(/'/g, "\\'");
  const fontPath = path.resolve(
    process.env.CAPTION_FONT_PATH || path.resolve(process.cwd(), 'assets', 'fonts', 'NotoSansDevanagari.ttf')
  )
    .replace(/\\/g, '/').replace(/^([A-Za-z]):/, '$1\\:').replace(/'/g, "\\'");
  const filter = [
    'scale=1080:1920:force_original_aspect_ratio=increase',
    'crop=1080:1920',
    'setsar=1',
    `drawtext=fontfile='${fontPath}':textfile='${hookTextPath}':fontcolor=white:fontsize=62:borderw=4:bordercolor=black@0.85:x=(w-text_w)/2:y=h*0.12:line_spacing=10`,
    'fps=30',
    'format=yuv420p'
  ].join(',');
  await execFileAsync(resolveClipBridgeTools().ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-ss', String(start), '-i', sourcePath, '-t', String(duration),
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', filter, '-af', 'loudnorm=I=-16:LRA=11:TP=-1.5',
    '-c:v', 'libx264', '-threads', '1', '-preset', 'veryfast', '-crf', '20',
    '-profile:v', 'high', '-level', '4.1',
    '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
    '-movflags', '+faststart', outputPath
  ], { timeout: 8 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 });
}

export async function stageClipThroughOmesRoute(
  { accountId, fileStream, filename },
  { fetchImpl = fetch, secret = process.env.CRON_SECRET, baseUrl } = {}
) {
  if (!secret) throw new Error('CRON_SECRET is required to hand off a clip through Instagram OMES.');
  const apiBase = baseUrl || process.env.PUBLIC_API_URL || process.env.API_BASE_URL ||
    `http://127.0.0.1:${Number(process.env.PORT) || 4000}`;
  const endpoint = new URL('/api/instagram/stage', apiBase);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new Error('The configured backend API URL for OMES handoff is invalid.');
  }
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'video/mp4',
      'x-cron-secret': secret,
      'x-instagram-account-id': accountId,
      'x-file-name': encodeURIComponent(filename)
    },
    body: fileStream,
    duplex: 'half',
    signal: AbortSignal.timeout(12 * 60 * 1000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(result.error || `Instagram OMES staging rejected the clip (HTTP ${response.status}).`);
  }
  if (!result.reel?._id) throw new Error('Instagram OMES returned an invalid staging response.');
  return result.reel;
}

export function createClipBridgeEngine(overrides = {}) {
  const dependencies = {
    Job: ClipBridgeJob,
    Account: InstagramAccount,
    Profile: ChannelProfile,
    tempDirectory: TEMP_DIRECTORY,
    getCandidates: getChannelVideosHistory,
    getVideoContext: fetchOmesVideoContext,
    downloadVideo,
    getVideoDuration,
    extractAnalysisAudio,
    analyzeHook,
    selectPeakEnergySegment,
    generateCaptions,
    renderClip,
    stageReel: stageClipThroughOmesRoute,
    fs,
    ...overrides
  };

  async function purgeTemporaryFiles() {
    await dependencies.fs.mkdir(dependencies.tempDirectory, { recursive: true });
    const activeJobs = await dependencies.Job.find({ status: { $in: ACTIVE_STATUSES } })
      .select('_id').lean();
    const activeIds = new Set(activeJobs.map((job) => String(job._id)));
    const entries = await dependencies.fs.readdir(dependencies.tempDirectory);
    for (const entry of entries) {
      if (activeIds.has(entry)) continue;
      const target = path.resolve(dependencies.tempDirectory, entry);
      if (path.dirname(target) !== path.resolve(dependencies.tempDirectory)) continue;
      await dependencies.fs.rm(target, { recursive: true, force: true });
    }
  }

  async function processClipBridgeJob(jobId) {
    const job = await dependencies.Job.findById(jobId);
    if (!job) throw new Error('ClipPulse job was not found.');
    const directoryName = String(job._id);
    if (!/^[\da-f]{24}$/i.test(directoryName)) throw new Error('ClipPulse job ID is invalid.');
    const jobDirectory = path.join(dependencies.tempDirectory, directoryName);
    const sourcePath = path.join(jobDirectory, 'source.mp4');
    const audioPath = path.join(jobDirectory, 'analysis.mp3');
    const pcmPath = path.join(jobDirectory, 'energy.pcm');
    const outputPath = path.join(jobDirectory, 'hook-clip.mp4');
    const textPath = path.join(jobDirectory, 'hook.txt');
    let processingError;
    let cleanupError;
    let failedStage = 'staging';
    try {
      const accountFilter = job.target_instagram_account_id
        ? { instagramAccountId: job.target_instagram_account_id, linkedChannelId: job.channel_id }
        : { linkedChannelId: job.channel_id };
      const account = await dependencies.Account.findOne(accountFilter)
        .select('instagramAccountId username displayName').lean();
      if (!account?.instagramAccountId) {
        throw new Error('The selected Instagram OMES account is no longer linked to this YouTube channel.');
      }
      await purgeTemporaryFiles();
      failedStage = 'downloading';
      await dependencies.Job.findByIdAndUpdate(jobId, {
        $set: { status: 'downloading', error: '', error_message: '', failed_stage: '' }
      });
      await dependencies.fs.mkdir(jobDirectory, { recursive: true });
      let videoDuration;
      try {
        await dependencies.downloadVideo(job.video_id, sourcePath);
        videoDuration = await dependencies.getVideoDuration(sourcePath);
      } catch (error) {
        throw new Error(exactErrorMessage(error, 'downloading'));
      }
      if (videoDuration < job.duration_sec) {
        throw new Error(`The selected video is shorter than ${job.duration_sec} seconds.`);
      }

      failedStage = 'analyzing';
      await dependencies.Job.findByIdAndUpdate(jobId, { $set: { status: 'analyzing' } });
      try {
        await dependencies.extractAnalysisAudio(sourcePath, audioPath, pcmPath);
      } catch (error) {
        throw new Error(exactErrorMessage(error, 'analyzing'));
      }
      let videoContext = { transcript: '' };
      try {
        videoContext = await dependencies.getVideoContext(job.channel_id, job.video) || videoContext;
      } catch (error) {
        console.warn(`ClipPulse transcript lookup failed for ${job.video_id}: ${error.message}`);
      }
      let hook;
      try {
        const analysis = await dependencies.analyzeHook({
          audioPath, video: job.video, videoDuration, requestedDuration: job.duration_sec,
          transcript: videoContext.transcript || ''
        });
        const timestamps = validateHookSegment(analysis, videoDuration, job.duration_sec);
        const hookLine = String(analysis?.hook_line || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        if (timestamps && hookLine) hook = { ...timestamps, hook_line: hookLine };
      } catch (error) {
        console.warn(`ClipPulse Gemini hook analysis fell back to audio energy for ${job.video_id}: ${error.message}`);
      }
      if (!hook) {
        const pcm = await dependencies.fs.readFile(pcmPath);
        const timestamps = dependencies.selectPeakEnergySegment(pcm, videoDuration, job.duration_sec);
        hook = {
          ...timestamps,
          hook_line: String(videoContext.transcript || job.video_title).replace(/\s+/g, ' ').trim().slice(0, 120)
        };
        if (!hook.hook_line) hook.hook_line = 'A moment worth hearing again';
      }
      const profile = await dependencies.Profile.findOne({ channelId: job.channel_id }).lean();
      const hashtags = [
        ...(profile?.metadataBlueprint?.coreTags || []),
        ...(job.video.tags || [])
      ];
      const captionContext = {
        hook: hook.hook_line,
        videoTitle: job.video_title,
        youtubeUrl: job.youtube_url,
        hashtags,
        channelProfile: profile
      };
      const captions = await dependencies.generateCaptions(captionContext);

      failedStage = 'rendering';
      await dependencies.Job.findByIdAndUpdate(jobId, {
        $set: {
          status: 'rendering',
          start_sec: hook.start_sec,
          end_sec: hook.end_sec,
          hook_line: hook.hook_line,
          ig_caption: captions.ig_caption,
          fb_caption: captions.fb_caption
        }
      });
      await dependencies.fs.writeFile(textPath, hook.hook_line, 'utf8');
      try {
        await dependencies.renderClip({
          sourcePath, outputPath, textPath,
          start: hook.start_sec,
          duration: hook.end_sec - hook.start_sec
        });
      } catch (error) {
        throw new Error(exactErrorMessage(error, 'rendering'));
      }
      const rendered = await dependencies.fs.stat(outputPath);
      if (!rendered.size) throw new Error('FFmpeg produced an empty clip.');
      failedStage = 'staging';
      let reel;
      try {
        reel = await dependencies.stageReel({
          accountId: account.instagramAccountId,
          fileStream: createReadStream(outputPath),
          filename: `${job.video_id}-clippulse.mp4`
        });
      } catch (error) {
        throw new Error(exactErrorMessage(error, 'staging'));
      }
      await dependencies.Job.findByIdAndUpdate(jobId, {
        $set: {
          status: 'staged_to_omes',
          omes_reel_id: String(reel?._id || ''),
          preview_url: String(reel?.videoUrl || '')
        }
      });
    } catch (error) {
      processingError = error;
      const message = String(error.message || 'ClipPulse processing failed.').trim();
      await dependencies.Job.findByIdAndUpdate(jobId, {
        $set: {
          status: 'failed',
          error: message,
          error_message: message,
          failed_stage: failedStage
        }
      });
    } finally {
      try {
        await dependencies.fs.rm(jobDirectory, { recursive: true, force: true });
      } catch (error) {
        cleanupError = error;
      }
      const update = {
        source_deleted: !cleanupError,
        cleaned_up_at: cleanupError ? null : new Date()
      };
      if (cleanupError) {
        update.status = 'failed';
        update.error = `Temporary source cleanup failed: ${cleanupError.message}`;
      }
      try {
        await dependencies.Job.findByIdAndUpdate(jobId, { $set: update });
      } catch (error) {
        cleanupError = cleanupError
          ? new AggregateError([cleanupError, error], 'ClipPulse cleanup state could not be persisted.')
          : error;
      }
    }
    if (processingError || cleanupError) {
      if (processingError && cleanupError) {
        throw new AggregateError([processingError, cleanupError], 'ClipPulse processing and cleanup both failed.');
      }
      throw processingError || cleanupError;
    }
    return dependencies.Job.findById(jobId);
  }

  return { processClipBridgeJob, purgeTemporaryFiles };
}

const defaultEngine = createClipBridgeEngine();
export const processClipBridgeJob = (...args) => defaultEngine.processClipBridgeJob(...args);
export const purgeClipBridgeTemporaryFiles = (...args) => defaultEngine.purgeTemporaryFiles(...args);

export async function listClipBridgeVideos(channelId, { limit = 30, getCandidates = getChannelVideosHistory, Job = ClipBridgeJob } = {}) {
  const videos = await getCandidates(channelId, limit);
  const recentJobs = await Job.find({
    channel_id: channelId,
    video_id: { $in: videos.map((video) => video.videoId) },
    cooldown_until: { $gt: new Date() }
  }).select('video_id').lean();
  const coolingDown = new Set(recentJobs.map((job) => job.video_id));
  return [...videos]
    .map((video) => ({ ...video, alreadyClipped: coolingDown.has(video.videoId) }))
    .sort((left, right) => Number(right.views || 0) - Number(left.views || 0) ||
      new Date(right.publishedAt || 0) - new Date(left.publishedAt || 0));
}

export async function createClipBridgeJob({
  channelId, videoId, durationSec, Job = ClipBridgeJob, getCandidates = getChannelVideosHistory,
  cooldownDays = DUPLICATE_COOLDOWN_DAYS,
  targetInstagramAccountId = '',
  targetInstagramHandle = '',
  saveFacebookPackage = false
}) {
  const videos = await getCandidates(channelId, 50);
  const candidate = videos.find((video) => video.videoId === videoId);
  if (!candidate) throw new Error('The selected video is not in this connected YouTube channel history.');
  const now = new Date();
  const cooldownUntil = new Date(now.getTime() + cooldownDays * 24 * 60 * 60 * 1000);
  await Job.updateMany(
    { channel_id: channelId, video_id: videoId, cooldown_guard: true, cooldown_until: { $lte: now } },
    { $set: { cooldown_guard: false } }
  );
  const youtubeUrl = buildYoutubeUrl(videoId);
  try {
    return await Job.create({
      channel_id: channelId,
      video_id: videoId,
      video_title: candidate.title || '',
      youtube_url: youtubeUrl,
      duration_sec: durationSec,
      target_instagram_account_id: targetInstagramAccountId,
      target_instagram_handle: targetInstagramHandle,
      save_facebook_reels_package: saveFacebookPackage,
      status: 'queued',
      cooldown_until: cooldownUntil,
      cooldown_guard: true,
      video: {
        title: candidate.title || '',
        description: candidate.description || '',
        tags: candidate.tags || [],
        privacyStatus: candidate.privacyStatus || 'public',
        thumbnailUrl: candidate.thumbnailUrl || '',
        defaultLanguage: candidate.defaultLanguage || '',
        defaultAudioLanguage: candidate.defaultAudioLanguage || ''
      }
    });
  } catch (error) {
    if (error.code === 11000) {
      const duplicate = new Error(`This video was already clipped within the ${cooldownDays}-day cooldown.`);
      duplicate.status = 409;
      throw duplicate;
    }
    throw error;
  }
}
