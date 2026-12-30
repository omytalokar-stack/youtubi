import { Router } from 'express';
import ClipBridgeJob from '../models/ClipBridgeJob.js';
import {
  createClipBridgeJob, listClipBridgeVideos, processClipBridgeJob, purgeClipBridgeTemporaryFiles,
  summarizeClipHistory
} from '../services/clip_bridge_engine.js';

const router = Router();
const validClipDurations = [15, 20, 30];

function getChannelId(value) {
  return typeof value === 'string' ? value.trim() : '';
}

router.get('/videos', async (req, res, next) => {
  const channelId = getChannelId(req.query.channelId);
  if (!channelId) return res.status(400).json({ error: 'channelId is required.' });
  try {
    res.set('Cache-Control', 'no-store').json({
      videos: await listClipBridgeVideos(channelId)
    });
  } catch (error) {
    next(error);
  }
});

router.post('/generate', async (req, res, next) => {
  const channelId = getChannelId(req.body?.channelId);
  const videoId = typeof req.body?.video_id === 'string' ? req.body.video_id.trim() : '';
  const durationSec = Number(req.body?.duration_sec ?? 20);
  if (!channelId) return res.status(400).json({ error: 'channelId is required.' });
  if (!validClipDurations.includes(durationSec)) {
    return res.status(400).json({ error: 'duration_sec must be 15, 20, or 30.' });
  }
  if (videoId && !/^[\w-]{11}$/.test(videoId)) {
    return res.status(400).json({ error: 'video_id must be a valid YouTube video ID.' });
  }

  try {
    let selectedVideoId = videoId;
    if (!selectedVideoId) {
      const candidates = await listClipBridgeVideos(channelId);
      selectedVideoId = candidates.find((candidate) => !candidate.alreadyClipped)?.videoId || '';
      if (!selectedVideoId) {
        return res.status(409).json({ error: 'No eligible recent videos are available within the duplicate cooldown.' });
      }
    }
    await purgeClipBridgeTemporaryFiles();
    const job = await createClipBridgeJob({ channelId, videoId: selectedVideoId, durationSec });
    void processClipBridgeJob(String(job._id)).catch((error) => {
      console.error(`ClipPulse job ${job._id} failed:`, error.message);
    });
    return res.status(202).json({ job: { id: String(job._id), status: job.status } });
  } catch (error) {
    if (error.status === 409) return res.status(409).json({ error: error.message });
    return next(error);
  }
});

router.get('/history', async (req, res, next) => {
  const channelId = getChannelId(req.query.channelId);
  if (!channelId) return res.status(400).json({ error: 'channelId is required.' });
  try {
    const clips = await ClipBridgeJob.find({ channel_id: channelId })
      .select(
        'video_id video_title youtube_url preview_url start_sec end_sec hook_line ig_caption fb_caption status source_deleted cleaned_up_at created_at'
      )
      .sort({ created_at: -1 })
      .lean();
    const history = clips.map((clip) => ({
      video_id: clip.video_id,
      video_title: clip.video_title,
      youtube_url: clip.youtube_url,
      preview_url: clip.preview_url,
      start_sec: clip.start_sec,
      end_sec: clip.end_sec,
      hook_line: clip.hook_line,
      ig_caption: clip.ig_caption,
      fb_caption: clip.fb_caption,
      status: clip.status,
      source_deleted: clip.source_deleted,
      cleaned_up_at: clip.cleaned_up_at,
      created_at: clip.created_at
    }));
    res.set('Cache-Control', 'no-store').json({
      summary: summarizeClipHistory(history),
      clips: history
    });
  } catch (error) {
    next(error);
  }
});

export default router;
