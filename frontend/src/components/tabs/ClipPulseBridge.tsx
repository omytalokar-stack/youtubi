import { useCallback, useEffect, useState } from 'react';
import { Check, Clipboard, ExternalLink, Film, LoaderCircle, RefreshCw, Sparkles } from 'lucide-react';
import { api } from '../../lib/api';
import { useApp } from '../../context/AppContext';

type VideoCandidate = {
  videoId: string;
  title: string;
  publishedAt: string;
  views: number;
  thumbnailUrl: string;
  alreadyClipped: boolean;
};
type ClipStatus = 'queued' | 'downloading' | 'analyzing' | 'rendering' | 'staged_to_omes' | 'failed';
type InstagramTarget = {
  instagramAccountId: string;
  handle: string;
  displayName: string;
  isActive: boolean;
};
type ClipRecord = {
  video_id: string;
  video_title: string;
  youtube_url: string;
  preview_url: string;
  start_sec: number | null;
  end_sec: number | null;
  hook_line: string;
  ig_caption: string;
  fb_caption: string;
  save_facebook_reels_package: boolean;
  target_instagram_account_id: string;
  target_instagram_handle: string;
  status: ClipStatus;
  error_message: string;
  failed_stage: 'downloading' | 'analyzing' | 'rendering' | 'staging' | '';
  source_deleted: boolean;
  cleaned_up_at: string | null;
  created_at: string;
};
type HistoryResponse = {
  summary: { total_clips: number; staged_to_omes: number; failed_clips: number; last_clip_at: string | null };
  clips: ClipRecord[];
};

const emptyHistory: HistoryResponse = {
  summary: { total_clips: 0, staged_to_omes: 0, failed_clips: 0, last_clip_at: null },
  clips: []
};

const statusLabels: Record<ClipStatus, string> = {
  queued: 'Queued',
  downloading: 'Downloading',
  analyzing: 'Analyzing hook',
  rendering: 'Rendering',
  staged_to_omes: 'Staged to OMES',
  failed: 'Failed'
};

function formatDate(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short'
  }).format(date);
}

export function ClipPulseBridge() {
  const { channelId, channels, setNotice } = useApp();
  const [videos, setVideos] = useState<VideoCandidate[]>([]);
  const [history, setHistory] = useState<HistoryResponse>(emptyHistory);
  const [selectedVideo, setSelectedVideo] = useState('');
  const [targets, setTargets] = useState<InstagramTarget[]>([]);
  const [selectedTarget, setSelectedTarget] = useState('');
  const [saveFacebookPackage, setSaveFacebookPackage] = useState(true);
  const [duration, setDuration] = useState<15 | 20 | 30>(20);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const channelTitle = channels.find((channel) => channel.channelId === channelId)?.channelTitle || 'Active channel';
  const activeJob = history.clips.some((clip) => ['queued', 'downloading', 'analyzing', 'rendering'].includes(clip.status));

  const refresh = useCallback(async (requestedChannelId: string, initial = false) => {
    if (!requestedChannelId) {
      setVideos([]);
      setHistory(emptyHistory);
      setLoading(false);
      return;
    }
    if (initial) setLoading(true);
    setError('');
    try {
      const query = `?channelId=${encodeURIComponent(requestedChannelId)}`;
      const [videoResponse, targetResponse, historyResponse] = await Promise.all([
        api<{ videos: VideoCandidate[] }>(`/clip-bridge/videos${query}`, undefined, { forceRefresh: true }),
        api<{ targets: InstagramTarget[] }>(`/clip-bridge/targets${query}`, undefined, { forceRefresh: true }),
        api<HistoryResponse>(`/clip-bridge/history${query}`, undefined, { forceRefresh: true })
      ]);
      setVideos(videoResponse.videos);
      setTargets(targetResponse.targets);
      setSelectedTarget((current) => targetResponse.targets.some((target) => target.instagramAccountId === current)
        ? current
        : targetResponse.targets.find((target) => target.isActive)?.instagramAccountId ||
          targetResponse.targets[0]?.instagramAccountId || '');
      setHistory(historyResponse);
      setSelectedVideo((current) => current && videoResponse.videos.some((video) => video.videoId === current)
        ? current
        : '');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load ClipPulse history.');
    } finally {
      if (initial) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh(channelId, true);
  }, [channelId, refresh]);

  useEffect(() => {
    if (!channelId || !activeJob) return;
    const timer = window.setInterval(() => void refresh(channelId), 2500);
    return () => window.clearInterval(timer);
  }, [activeJob, channelId, refresh]);

  async function generateClip() {
    if (!channelId) return;
    setGenerating(true);
    setError('');
    try {
      const result = await api<{ job: { id: string; status: ClipStatus } }>('/clip-bridge/generate', {
        method: 'POST',
        body: JSON.stringify({
          channelId,
          ...(selectedVideo ? { video_id: selectedVideo } : {}),
          duration_sec: duration,
          target_instagram_account_id: selectedTarget,
          save_facebook_reels_package: saveFacebookPackage
        })
      });
      setNotice(`ClipPulse job ${result.job.status}. The generated clip will appear in history.`);
      await refresh(channelId);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Clip generation could not start.');
    } finally {
      setGenerating(false);
    }
  }

  async function copyCaption(key: string, caption: string) {
    try {
      await navigator.clipboard.writeText(caption);
      setCopied(key);
      window.setTimeout(() => setCopied((current) => current === key ? '' : current), 1800);
    } catch {
      setError('Clipboard access is unavailable in this browser.');
    }
  }

  const eligibleVideos = videos.filter((video) => !video.alreadyClipped);
  const noVideos = !loading && videos.length === 0;
  const noEligibleVideos = !loading && videos.length > 0 && eligibleVideos.length === 0;

  return <div className="page-stack clippulse-page">
    <div className="page-heading-row">
      <div>
        <div className="eyebrow"><span className="eyebrow-line" /> SHORT-FORM GROWTH BRIDGE</div>
        <h1>ClipPulse Bridge<span className="heading-period">.</span></h1>
        <p className="page-subtitle">Turn songs from <strong>{channelTitle}</strong> into vertical hook clips, then stage them through Instagram OMES.</p>
      </div>
      <button className="button button-secondary" type="button" onClick={() => void refresh(channelId)} disabled={loading}>
        <RefreshCw size={14} /> Refresh
      </button>
    </div>

    {error && <div className="clippulse-error" role="alert">{error}</div>}

    <section className="clippulse-summary" aria-label="ClipPulse summary">
      <div className="clippulse-stat"><span>Total Clips Created</span><strong>{history.summary.total_clips}</strong></div>
      <div className="clippulse-stat"><span>Staged to OMES</span><strong>{history.summary.staged_to_omes}</strong></div>
      <div className="clippulse-stat"><span>Failed</span><strong>{history.summary.failed_clips}</strong></div>
      <div className="clippulse-stat"><span>Storage Status</span><strong className="clippulse-clean"><Check size={16} /> Source deleted ✓</strong></div>
    </section>

    <section className="panel clippulse-controls">
      <div className="section-heading">
        <div><span className="section-kicker">CREATE A NEW CLIP</span><h2>Find the moment worth replaying</h2></div>
        <span className="channel-lock"><Sparkles size={13} /> {channelTitle}</span>
      </div>
      <div className="clippulse-control-grid">
        <label className="field">
          <span>Source video</span>
          <select value={selectedVideo} onChange={(event) => setSelectedVideo(event.target.value)} disabled={loading || videos.length === 0}>
            <option value="">Auto-pick best song or recent video</option>
            {videos.map((video) => <option key={video.videoId} value={video.videoId} disabled={video.alreadyClipped}>
              {video.title || video.videoId}{video.alreadyClipped ? ' · cooldown' : ''}
            </option>)}
          </select>
          <small>{noVideos ? 'No recent videos were found for this channel.' : noEligibleVideos ? 'All recent videos are in the duplicate cooldown.' : 'High-performing videos are listed first; cooled-down videos cannot be selected.'}</small>
        </label>
        <label className="field">
          <span>Target Instagram Account</span>
          <select value={selectedTarget} onChange={(event) => setSelectedTarget(event.target.value)} disabled={loading || targets.length === 0}>
            {targets.length === 0 && <option value="">No linked OMES account found</option>}
            {targets.map((target) => <option key={target.instagramAccountId} value={target.instagramAccountId}>
              {target.handle}{target.isActive ? ' · active' : ''}
            </option>)}
          </select>
          <small>{targets.length ? 'The selected OMES account will receive the staged Reel.' : 'Link an Instagram OMES account to this YouTube channel first.'}</small>
        </label>
        <div className="field">
          <span>Clip length</span>
          <div className="clippulse-duration" role="group" aria-label="Clip length">
            {([15, 20, 30] as const).map((seconds) => <button
              key={seconds}
              type="button"
              className={duration === seconds ? 'selected' : ''}
              aria-pressed={duration === seconds}
              onClick={() => setDuration(seconds)}
            >{seconds}s</button>)}
          </div>
        </div>
      </div>
      <label className="clippulse-facebook-toggle">
        <input type="checkbox" checked={saveFacebookPackage} onChange={(event) => setSaveFacebookPackage(event.target.checked)} />
        <span><strong>Save Facebook Reels caption package</strong><small>Track a copy-ready Facebook caption with this job.</small></span>
      </label>
      <button className="button button-primary clippulse-generate" type="button" onClick={() => void generateClip()}
        disabled={!channelId || generating || activeJob || noVideos || noEligibleVideos || !selectedTarget}>
        {generating || activeJob ? <LoaderCircle size={15} className="spin" /> : <Film size={15} />}
        Generate Hook Clip &amp; Stage to OMES
      </button>
      {activeJob && <span className="clippulse-running">A clip is being processed. This page will refresh its status automatically.</span>}
    </section>

    <section className="clippulse-history">
      <div className="section-heading">
        <div><span className="section-kicker">CHANNEL HISTORY</span><h2>Hooks, captions &amp; handoffs</h2></div>
        <span className="small-muted">{history.summary.total_clips} clips · latest {formatDate(history.summary.last_clip_at)}</span>
      </div>
      {loading ? <div className="clippulse-empty"><LoaderCircle size={20} className="spin" /> Loading channel clips…</div>
        : history.clips.length === 0 ? <div className="clippulse-empty"><Film size={22} /><strong>No ClipPulse clips yet</strong><span>Choose a recent video above to make the first short.</span></div>
          : <div className="clippulse-list">{history.clips.map((clip, index) => {
            const key = `${clip.video_id}-${clip.created_at}-${index}`;
            return <article className="panel clippulse-card" key={key}>
              <div className="clippulse-card-top">
                <div className="clippulse-video-title">
                  <Film size={16} />
                  <div><strong>{clip.video_title || clip.video_id}</strong><span>{formatDate(clip.created_at)}</span></div>
                </div>
                <span className={`clippulse-status status-${clip.status}`}>{statusLabels[clip.status]}</span>
              </div>
              <div className="clippulse-target-meta">
                <span>OMES target: <strong>{clip.target_instagram_handle || 'Default linked account'}</strong></span>
                {clip.save_facebook_reels_package && <span className="facebook-saved">Facebook Reels package saved</span>}
              </div>
              {clip.preview_url && <video className="clippulse-preview" src={clip.preview_url} controls preload="metadata" playsInline />}
              {clip.status === 'failed' && <div className="clippulse-failure" role="alert">
                <strong>Failure reason{clip.failed_stage ? ` · ${clip.failed_stage}` : ''}</strong>
                <span>{clip.error_message || 'The job failed without a recorded error reason.'}</span>
              </div>}
              <div className="clippulse-hook">
                <span className="section-kicker">HOOK · {clip.start_sec ?? '—'}s–{clip.end_sec ?? '—'}s</span>
                <strong>{clip.hook_line || (clip.status === 'failed' ? 'Hook unavailable' : 'Hook analysis pending…')}</strong>
              </div>
              <div className="clippulse-captions">
                {[['Instagram Reels', clip.ig_caption], ['Facebook Reels', clip.fb_caption]].map(([label, caption]) =>
                  <div className="clippulse-caption" key={label}>
                    <div className="clippulse-caption-head"><strong>{label}</strong>
                      <button type="button" aria-label={`Copy ${label} caption`} onClick={() => void copyCaption(`${key}-${label}`, String(caption))}>
                        {copied === `${key}-${label}` ? <Check size={13} /> : <Clipboard size={13} />}
                        {copied === `${key}-${label}` ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                    <p>{caption || 'Caption will appear when analysis completes.'}</p>
                  </div>
                )}
              </div>
              <div className="clippulse-card-footer">
                <a href={clip.youtube_url} target="_blank" rel="noreferrer"><ExternalLink size={13} /> Open full song on YouTube</a>
                <span className={clip.source_deleted ? 'deleted' : ''}>
                  {clip.source_deleted ? <Check size={13} /> : <LoaderCircle size={13} />}
                  {clip.source_deleted ? `Source deleted${clip.cleaned_up_at ? ` · ${formatDate(clip.cleaned_up_at)}` : ''}` : 'Temporary source cleanup pending'}
                </span>
              </div>
            </article>;
          })}</div>}
    </section>
  </div>;
}
