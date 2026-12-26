import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react';
import { ArrowLeft, Check, ExternalLink, Eye, Heart, Instagram, LoaderCircle, LockKeyhole, LogOut, Save, Settings2, Trash2, UploadCloud, Users } from 'lucide-react';
import { API_URL, api } from '../../lib/api';
import { useApp } from '../../context/AppContext';

type InstagramLanguage = 'Hindi' | 'Hinglish' | 'Marathi' | 'English';
type InstagramAccount = {
  _id: string;
  instagramAccountId: string;
  username: string;
  displayName: string;
  linkedChannelId: string;
  linkedChannel: { channelId: string; channelTitle: string } | null;
  isActive: boolean;
  autoPostEnabled: boolean;
  publishTimeIst: string;
  lastAutoPostDate: string;
  lastPostStatus: 'idle' | 'queued' | 'published' | 'failed';
  lastPostError: string;
  niche: string;
  language: InstagramLanguage;
  toneAndStyle: string;
  fixedFooter: string;
  coreHashtags: string[];
  scheduleTimesIst: string[];
  enabled: boolean;
};
type InstagramPackage = {
  hook: string;
  caption: string;
  hashtags: string[];
  altText: string;
  firstComment: string;
  bestPostingWindow: string;
};
type InstagramReel = {
  _id: string;
  accountId: string;
  filename: string;
  status: 'processing' | 'preparing' | 'staged' | 'optimizing' | 'publishing' | 'published' | 'failed';
  algorithmPackage: InstagramPackage;
  publishedUrl: string;
  publishedAt?: string;
  error?: string;
  createdAt: string;
};
type InstagramInsights = {
  followersTotal: number | null;
  followersGained: number | null;
  latestReel: { views: number | null; likes: number | null };
  reels: Record<string, { views: number | null; likes: number | null }>;
  unavailableMetrics?: Record<string, string>;
};
type InstagramView = 'queue' | 'rules' | 'history';
type QueueFilter = 'all' | 'pending' | 'failed';

const emptyDna = {
  niche: '',
  language: 'Hindi' as InstagramLanguage,
  toneAndStyle: '',
  fixedFooter: '',
  coreHashtags: '',
  linkedChannelId: '',
};

export function InstagramOMES() {
  const { channels, setNotice } = useApp();
  const [accounts, setAccounts] = useState<InstagramAccount[]>([]);
  const [reels, setReels] = useState<InstagramReel[]>([]);
  const [sessionReady, setSessionReady] = useState(false);
  const [authorized, setAuthorized] = useState(false);
  const [unlockSecret, setUnlockSecret] = useState('');
  const [unlocking, setUnlocking] = useState(false);
  const [accountId, setAccountId] = useState('');
  const [dna, setDna] = useState(emptyDna);
  const [connecting, setConnecting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [scheduleSaving, setScheduleSaving] = useState(false);
  const [publishingNow, setPublishingNow] = useState(false);
  const [staging, setStaging] = useState(false);
  const [publishingId, setPublishingId] = useState('');
  const [videoUrl, setVideoUrl] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [view, setView] = useState<InstagramView>('queue');
  const [queueFilter, setQueueFilter] = useState<QueueFilter>('all');
  const [insights, setInsights] = useState<InstagramInsights | null>(null);
  const [insightsLoading, setInsightsLoading] = useState(false);
  const [insightsError, setInsightsError] = useState('');
  const [deletingId, setDeletingId] = useState('');
  const insightsRequestId = useRef(0);

  const account = useMemo(() => accounts.find((item) => item.instagramAccountId === accountId), [accounts, accountId]);
  const activeReels = useMemo(() => reels.filter((reel) => reel.accountId === account?._id), [reels, account]);
  const queueReels = activeReels.filter((reel) => ['processing', 'preparing', 'staged', 'optimizing', 'failed'].includes(reel.status));
  const filteredQueue = queueReels.filter((reel) => queueFilter === 'all' ||
    (queueFilter === 'pending' ? ['processing', 'preparing', 'staged', 'optimizing'].includes(reel.status) : reel.status === 'failed'));
  const publishedReels = activeReels.filter((reel) => reel.status === 'published');

  const refresh = useCallback(async () => {
    const [{ accounts: connected }, { reels: staged }] = await Promise.all([
      api<{ accounts: InstagramAccount[] }>('/instagram/accounts', undefined, { forceRefresh: true }),
      api<{ reels: InstagramReel[] }>('/instagram/reels', undefined, { forceRefresh: true })
    ]);
    setAccounts(connected);
    setReels(staged);
    setAccountId((current) => connected.some((item) => item.instagramAccountId === current)
      ? current
      : connected.find((item) => item.isActive)?.instagramAccountId || connected[0]?.instagramAccountId || '');
  }, []);

  const loadInsights = useCallback(async () => {
    const requestId = ++insightsRequestId.current;
    if (!accountId) {
      setInsights(null);
      setInsightsError('');
      setInsightsLoading(false);
      return;
    }
    setInsightsLoading(true);
    setInsightsError('');
    try {
      const query = `?accountId=${encodeURIComponent(accountId)}`;
      const result = await api<InstagramInsights>(`/instagram/insights${query}`, undefined, { forceRefresh: true });
      if (requestId === insightsRequestId.current) setInsights(result);
    } catch (error) {
      if (requestId === insightsRequestId.current) {
        setInsightsError(error instanceof Error ? error.message : 'Could not load Instagram insights.');
      }
    } finally {
      if (requestId === insightsRequestId.current) setInsightsLoading(false);
    }
  }, [accountId]);

  useEffect(() => {
    api<{ authenticated: boolean }>('/instagram/session').then(({ authenticated }) => {
      setAuthorized(authenticated);
      setSessionReady(true);
    }).catch((error) => {
      setSessionReady(true);
      setNotice(error instanceof Error ? error.message : 'Could not check Instagram OMES access.');
    });
  }, [setNotice]);

  useEffect(() => {
    if (!sessionReady || !authorized) return;
    refresh().catch((error) => setNotice(error instanceof Error ? error.message : 'Could not load Instagram accounts.'));
  }, [authorized, refresh, sessionReady, setNotice]);

  useEffect(() => {
    if (!sessionReady || !authorized) return;
    loadInsights();
  }, [authorized, loadInsights, sessionReady]);

  useEffect(() => {
    if (!sessionReady || !authorized || !reels.some((reel) =>
      ['processing', 'preparing'].includes(reel.status))) return;
    const timer = window.setInterval(() => {
      refresh().catch((error) => setNotice(error instanceof Error ? error.message : 'Could not refresh Reel status.'));
    }, 2000);
    return () => window.clearInterval(timer);
  }, [authorized, refresh, reels, sessionReady, setNotice]);

  useEffect(() => {
    if (!account) {
      setDna(emptyDna);
      return;
    }
    setDna({
      niche: account.niche || '',
      language: account.language || 'Hindi',
      toneAndStyle: account.toneAndStyle || '',
      fixedFooter: account.fixedFooter || '',
      coreHashtags: (account.coreHashtags || []).join(', '),
      linkedChannelId: account.linkedChannelId || '',
    });
  }, [account]);

  async function connectAccount() {
    setConnecting(true);
    try {
      const { url } = await api<{ url: string }>('/instagram/connect', { method: 'POST', body: JSON.stringify({}) });
      window.location.assign(url);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not start Instagram authorization.');
      setConnecting(false);
    }
  }

  async function unlock(event: FormEvent) {
    event.preventDefault();
    setUnlocking(true);
    try {
      await api('/instagram/session', { method: 'POST', body: JSON.stringify({ secret: unlockSecret }) });
      setUnlockSecret('');
      setAuthorized(true);
      setNotice('Instagram OMES unlocked for this browser session.');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not unlock Instagram OMES.');
    } finally {
      setUnlocking(false);
    }
  }

  async function lock() {
    try {
      await api('/instagram/session', { method: 'DELETE' });
      setAuthorized(false);
      setAccounts([]);
      setReels([]);
      setNotice('Instagram OMES session locked.');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not lock Instagram OMES.');
    }
  }

  async function saveDna(event: FormEvent) {
    event.preventDefault();
    if (!account) return;
    setSaving(true);
    try {
      const payload = {
        ...dna,
        coreHashtags: dna.coreHashtags.split(',').map((tag) => tag.trim().replace(/^#/, '')).filter(Boolean)
      };
      await api(`/instagram/accounts/${encodeURIComponent(account.instagramAccountId)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload)
      });
      await refresh();
      setNotice('Instagram Algorithm DNA saved.');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not save Instagram DNA.');
    } finally {
      setSaving(false);
    }
  }

  async function switchAccount(nextAccountId: string) {
    if (!nextAccountId || nextAccountId === accountId) return;
    try {
      await api('/instagram/accounts/switch', {
        method: 'POST',
        body: JSON.stringify({ accountId: nextAccountId })
      });
      setAccounts((current) => current.map((item) => ({
        ...item,
        isActive: item.instagramAccountId === nextAccountId
      })));
      setAccountId(nextAccountId);
      setNotice('Active Instagram account switched.');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not switch Instagram accounts.');
    }
  }

  async function updateSchedule(update: { autoPostEnabled?: boolean; publishTimeIst?: string }) {
    if (!account || scheduleSaving) return;
    setScheduleSaving(true);
    try {
      await api(`/instagram/accounts/${encodeURIComponent(account.instagramAccountId)}/schedule`, {
        method: 'PATCH',
        body: JSON.stringify(update)
      });
      setAccounts((current) => current.map((item) => item._id === account._id
        ? { ...item, ...update, ...(update.autoPostEnabled !== undefined ? { enabled: update.autoPostEnabled } : {}) }
        : item));
      setNotice('Instagram account schedule updated.');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not update this Instagram schedule.');
      await refresh();
    } finally {
      setScheduleSaving(false);
    }
  }

  async function publishNow() {
    if (!account || publishingNow) return;
    setPublishingNow(true);
    try {
      const { result } = await api<{ result: { publishedUrl: string } }>(
        `/instagram/accounts/${encodeURIComponent(account.instagramAccountId)}/publish-now`,
        { method: 'POST', body: JSON.stringify({}) }
      );
      await refresh();
      await loadInsights();
      setNotice(result.publishedUrl ? `Reel published: ${result.publishedUrl}` : 'Reel published successfully.');
    } catch (error) {
      await refresh().catch(() => undefined);
      setNotice(error instanceof Error ? error.message : 'Could not publish a Reel for this Instagram account.');
    } finally {
      setPublishingNow(false);
    }
  }

  function chooseFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0] || null;
    setSelectedFile(file);
    setVideoUrl('');
  }

  async function stageReel(event: FormEvent) {
    event.preventDefault();
    if (!account) {
      setNotice('Connect an Instagram Professional account first.');
      return;
    }
    if (!selectedFile && !videoUrl.trim()) {
      setNotice('Choose an MP4 file or enter an HTTPS video URL.');
      return;
    }
    setStaging(true);
    try {
      if (selectedFile) {
        const response = await fetch(`${API_URL}/instagram/stage`, {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'video/mp4',
            'X-Instagram-Account-Id': account.instagramAccountId,
            'X-File-Name': encodeURIComponent(selectedFile.name)
          },
          body: selectedFile
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || `Upload failed (${response.status}).`);
      } else {
        await api('/instagram/stage', {
          method: 'POST',
          body: JSON.stringify({ accountId: account.instagramAccountId, videoUrl: videoUrl.trim() })
        });
      }
      setSelectedFile(null);
      setVideoUrl('');
      await refresh();
      setNotice('Raw Reel staged. No title or caption required.');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not stage this Reel.');
    } finally {
      setStaging(false);
    }
  }

  async function optimizeAndPublish(reel: InstagramReel) {
    if (!window.confirm(`Optimize and publish "${reel.filename}" to @${account?.username}?`)) return;
    setPublishingId(reel._id);
    try {
      const { result } = await api<{ result: { reel: InstagramReel; publishedUrl: string } }>(
        `/instagram/optimize-publish/${encodeURIComponent(reel._id)}`,
        { method: 'POST', body: JSON.stringify({}) }
      );
      await refresh();
      await loadInsights();
      setNotice(result.publishedUrl ? `Reel published: ${result.publishedUrl}` : 'Reel published successfully.');
    } catch (error) {
      await refresh().catch(() => undefined);
      setNotice(error instanceof Error ? error.message : 'Could not optimize and publish this Reel.');
    } finally {
      setPublishingId('');
    }
  }

  async function removeReel(reel: InstagramReel) {
    if (!window.confirm(`Remove "${reel.filename}" and delete its staged video?`)) return;
    setDeletingId(reel._id);
    try {
      await api(`/instagram/reels/${encodeURIComponent(reel._id)}`, { method: 'DELETE' });
      await refresh();
      setNotice('Reel and staged video removed.');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not remove this Reel.');
    } finally {
      setDeletingId('');
    }
  }

  if (!sessionReady) return <div className="loading-screen"><LoaderCircle size={22} className="spin" /><span>Checking Instagram OMES access…</span></div>;
  if (!authorized) return <div className="page-stack instagram-page">
    <div className="page-heading-row">
      <div><div className="eyebrow"><span className="eyebrow-line" /> INSTAGRAM OMES & REELS ALGORITHM ENGINE</div><h1>Unlock your publishing workspace<span className="heading-period">.</span></h1><p className="page-subtitle">Use your OMES access secret. It stays in this form only and is never saved in browser storage.</p></div>
      <div className="channel-lock"><LockKeyhole size={15} /> PROTECTED SESSION</div>
    </div>
    <section className="panel form-panel instagram-panel instagram-unlock-panel">
      <span className="section-kicker">PRIVATE PUBLISHING CONTROLS</span>
      <h2>Instagram OMES access</h2>
      <p className="page-subtitle">Unlocking uses the configured CRON_SECRET and an HttpOnly, 30-day browser session.</p>
      <form className="instagram-unlock-form" onSubmit={unlock}>
        <label className="field"><span>OMES access secret</span><input type="password" autoComplete="current-password" value={unlockSecret} onChange={(event) => setUnlockSecret(event.target.value)} required /></label>
        <button className="button button-primary" disabled={unlocking || !unlockSecret}>{unlocking ? 'Unlocking…' : <><LockKeyhole size={14} /> Unlock Instagram OMES</>}</button>
      </form>
    </section>
  </div>;

  return <div className="page-stack instagram-page">
    <div className="page-heading-row">
      <div>
        <button className="button button-secondary instagram-view-button" onClick={() => setView(view === 'rules' ? 'queue' : 'rules')}>
          {view === 'rules' ? <><ArrowLeft size={14} /> Back to Queue</> : <><Settings2 size={14} /> SEO &amp; Rules</>}
        </button>
        <div className="eyebrow"><span className="eyebrow-line" /> INSTAGRAM OMES & REELS ALGORITHM ENGINE</div>
        <h1>{view === 'rules' ? 'SEO & publishing rules' : view === 'history' ? 'Published Reel history' : 'Make every Reel ready to publish'}<span className="heading-period">.</span></h1>
        <p className="page-subtitle">{view === 'rules' ? 'Set the account voice, hashtags, and publishing schedule for your Reels.' : 'A dedicated Instagram workflow. Your YouTube Channel DNA and OMES remain separate.'}</p>
      </div>
      <div className="instagram-header-actions"><div className="channel-lock"><Instagram size={15} /> INSTAGRAM ONLY</div><button className="button button-secondary" onClick={lock}><LogOut size={14} /> Lock session</button></div>
    </div>

    <section className="panel instagram-account-switcher" aria-label="Instagram account controls">
      <div className="instagram-switcher-select">
        <span className="instagram-switcher-label">Connected Instagram accounts</span>
        <div className="instagram-account-options" role="group" aria-label="Switch Instagram account">
          {accounts.map((item) => <button
            type="button"
            key={item._id}
            className={`instagram-account-option ${item.instagramAccountId === accountId ? 'is-active' : ''}`}
            aria-pressed={item.instagramAccountId === accountId}
            onClick={() => switchAccount(item.instagramAccountId)}
          >
            <span className={`instagram-status-dot status-${item.lastPostStatus}`} />
            <span className="instagram-account-option-copy">
              <strong>@{item.username}</strong>
              <small>{item.linkedChannel?.channelTitle || 'No YouTube channel linked'}</small>
            </span>
          </button>)}
          {!accounts.length && <span className="small-muted">Connect an Instagram account to get started.</span>}
        </div>
      </div>
      {account && <div className="instagram-account-schedule">
        <label className="instagram-schedule-toggle"><span><strong>Auto-post</strong><small>Account-specific daily schedule (IST)</small></span>
          <button type="button" className={`switch ${account.autoPostEnabled ? 'switch-on' : ''}`} role="switch" aria-checked={account.autoPostEnabled} disabled={scheduleSaving} onClick={() => updateSchedule({ autoPostEnabled: !account.autoPostEnabled })}><span /></button>
        </label>
        <label className="field instagram-time-picker"><span>Publish time · IST</span><input type="time" value={account.publishTimeIst || '16:00'} disabled={scheduleSaving} onChange={(event) => {
          if (/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(event.target.value)) {
            updateSchedule({ publishTimeIst: event.target.value });
          }
        }} /></label>
        <div className="instagram-last-post"><small>Last auto post</small><strong>{account.lastAutoPostDate || 'Never'}</strong>{account.lastPostError && <span title={account.lastPostError} className="instagram-error">{account.lastPostError}</span>}</div>
        <button className="button button-primary instagram-publish-now" disabled={publishingNow || !activeReels.some((reel) => reel.status === 'staged')} onClick={publishNow}>
          {publishingNow ? <><LoaderCircle size={14} className="spin" /> Publishing…</> : 'Publish Now'}
        </button>
      </div>}
    </section>

    <section className="instagram-stats-grid" aria-label="Instagram account insights">
      <InsightCard icon={<Users size={16} />} label="Total followers" value={formatMetric(insights?.followersTotal)} loading={insightsLoading} />
      <InsightCard icon={<Users size={16} />} label="Followers gained · 7 days" value={formatSignedMetric(insights?.followersGained)} loading={insightsLoading} />
      <InsightCard icon={<Eye size={16} />} label="Latest Reel views" value={formatMetric(insights?.latestReel.views)} loading={insightsLoading} />
      <InsightCard icon={<Heart size={16} />} label="Latest Reel likes" value={formatMetric(insights?.latestReel.likes)} loading={insightsLoading} />
      {insightsError && <div className="instagram-insights-error" role="status">{insightsError}<button className="button button-secondary" onClick={loadInsights}>Retry</button></div>}
    </section>

    {view === 'rules' ? <section className="panel form-panel instagram-panel">
      <div className="section-heading">
        <div><span className="section-kicker">01 — INSTAGRAM ACCOUNT &amp; ALGORITHM DNA</span><h2>Account voice and publishing rules</h2></div>
        <span className="locked-badge"><LockKeyhole size={12} /> ACCOUNT SCOPED</span>
      </div>
      <div className="instagram-connect-row">
        <div className="instagram-account-summary">
          <span className="instagram-account-icon"><Instagram size={17} /></span>
          <div><strong>{account ? `@${account.username}` : 'No Instagram account connected'}</strong><small>Professional Creator or Business account</small></div>
        </div>
        <div className="instagram-account-actions">
          <button className="button button-secondary" onClick={connectAccount} disabled={connecting}>{connecting ? <LoaderCircle size={14} className="spin" /> : <Instagram size={14} />}{connecting ? 'Connecting…' : account ? 'Connect another account' : 'Connect Instagram'}</button>
        </div>
      </div>
      {account && <form onSubmit={saveDna}>
        <div className="form-grid instagram-form-grid">
          <label className="field"><span>Niche</span><input value={dna.niche} onChange={(event) => setDna({ ...dna, niche: event.target.value })} placeholder="e.g. devotional stories, food, fitness" /></label>
          <label className="field"><span>Caption language</span><select value={dna.language} onChange={(event) => setDna({ ...dna, language: event.target.value as InstagramLanguage })}><option>Hindi</option><option>Hinglish</option><option>Marathi</option><option>English</option></select></label>
          <label className="field"><span>Linked YouTube channel</span><select value={dna.linkedChannelId} onChange={(event) => setDna({ ...dna, linkedChannelId: event.target.value })}><option value="">Not linked</option>{channels.map((channel) => <option key={channel.channelId} value={channel.channelId}>{channel.channelTitle}</option>)}</select></label>
          <label className="field field-wide"><span>Caption style</span><textarea rows={2} value={dna.toneAndStyle} onChange={(event) => setDna({ ...dna, toneAndStyle: event.target.value })} placeholder="Describe the voice, tone, pacing, and audience." /></label>
          <label className="field field-wide"><span>Locked account footer <small>Appended to every generated caption</small></span><textarea rows={2} value={dna.fixedFooter} onChange={(event) => setDna({ ...dna, fixedFooter: event.target.value })} placeholder="e.g. Jai Maa Bhavani! Har Har Mahadev!" /></label>
          <label className="field"><span>Core hashtags <small>Comma separated</small></span><input value={dna.coreHashtags} onChange={(event) => setDna({ ...dna, coreHashtags: event.target.value })} placeholder="your-niche, brand-name" /></label>
        </div>
        <div className="form-actions instagram-actions"><span className="save-hint">{account.autoPostEnabled && <><Check size={14} /> Scheduled publishing enabled</>}</span><button className="button button-primary" disabled={saving}>{saving ? 'Saving…' : <><Save size={15} /> Save Instagram DNA</>}</button></div>
      </form>}
    </section> : view === 'history' ? <section className="panel form-panel instagram-panel">
      <div className="instagram-list-heading">
        <div><span className="section-kicker">PUBLISHED REELS</span><h2>Publishing history <span className="small-muted">({publishedReels.length})</span></h2></div>
        <button className="button button-secondary" onClick={() => setView('queue')}><ArrowLeft size={14} /> Back to Queue</button>
      </div>
      {publishedReels.length ? <div className="instagram-history">{publishedReels.map((reel) => {
        const metrics = insights?.reels[reel._id];
        return <article className="instagram-history-row" key={reel._id}>
          <div className="instagram-history-copy"><strong>{reel.filename}</strong><small>{reel.publishedAt ? new Date(reel.publishedAt).toLocaleString() : 'Published'}</small><p>{reel.algorithmPackage?.caption || 'Caption unavailable'}</p></div>
          <div className="instagram-history-metric"><Eye size={14} /><span>{formatMetric(metrics?.views)}</span><small>Views</small></div>
          <div className="instagram-history-metric"><Heart size={14} /><span>{formatMetric(metrics?.likes)}</span><small>Likes</small></div>
          {reel.publishedUrl && <a className="instagram-open-link" href={reel.publishedUrl} target="_blank" rel="noreferrer" aria-label="Open published Reel"><ExternalLink size={14} /></a>}
        </article>;
      })}</div> : <div className="instagram-empty instagram-history-empty"><strong>No published Reels yet</strong><span>Successfully published videos will appear here.</span></div>}
    </section> : <>
      <section className="panel form-panel instagram-panel">
        <div className="section-heading">
          <div><span className="section-kicker">01 — RAW REEL STAGING (NO TITLE/CAPTION NEEDED)</span><h2>Queue an uncaptioned video</h2></div>
          <span className="timezone-badge"><UploadCloud size={13} /> MP4 · NO METADATA REQUIRED</span>
        </div>
        <form className="instagram-stage-form" onSubmit={stageReel}>
          <label className={`instagram-dropzone ${selectedFile ? 'has-file' : ''}`}>
            <input type="file" accept="video/mp4,.mp4" onChange={chooseFile} disabled={!account || staging} />
            <span className="instagram-drop-icon"><UploadCloud size={20} /></span>
            <strong>{selectedFile ? selectedFile.name : 'Choose a raw Reel MP4 or browse'}</strong>
            <small>{selectedFile ? `${(selectedFile.size / 1024 / 1024).toFixed(1)} MB · staged without a caption` : 'MP4 upload up to 500 MB. No title, caption, or hashtags needed.'}</small>
          </label>
          <div className="instagram-url-row"><span>OR</span><label className="field"><span>Public HTTPS video URL</span><input type="url" value={videoUrl} onChange={(event) => { setVideoUrl(event.target.value); setSelectedFile(null); }} placeholder="https://your-public-host/reel.mp4" disabled={!account || staging} /></label></div>
          <div className="form-actions instagram-actions"><span className="save-hint">{queueReels.length ? `${queueReels.length} Reel${queueReels.length === 1 ? '' : 's'} in queue` : 'Your queue is empty'}</span><button className="button button-primary" disabled={!account || staging}>{staging ? <><LoaderCircle size={14} className="spin" /> Staging…</> : <><UploadCloud size={15} /> Stage raw Reel</>}</button></div>
        </form>
      </section>
      <section className="panel form-panel instagram-panel">
        <div className="instagram-list-heading">
          <div><span className="section-kicker">02 — PENDING &amp; FAILED</span><h2>Reel queue</h2></div>
          <div className="instagram-queue-controls" aria-label="Queue filters">
            {(['all', 'pending', 'failed'] as QueueFilter[]).map((filter) => <button key={filter} className={`instagram-filter-button ${queueFilter === filter ? 'is-active' : ''}`} aria-pressed={queueFilter === filter} onClick={() => setQueueFilter(filter)}>{filter === 'all' ? 'All' : filter === 'pending' ? 'Pending' : 'Rejected / Failed'}</button>)}
            <button className="button button-secondary" onClick={() => setView('history')}>History <span className="small-muted">({publishedReels.length})</span></button>
          </div>
        </div>
        <div className="instagram-reel-list">
          {filteredQueue.length ? filteredQueue.map((reel) => <ReelCard key={reel._id} reel={reel} account={account} publishing={publishingId === reel._id} deleting={deletingId === reel._id} onPublish={() => optimizeAndPublish(reel)} onDelete={() => removeReel(reel)} />) :
            <div className="instagram-empty"><span className="empty-icon"><UploadCloud size={17} /></span><strong>{queueReels.length ? 'No Reels in this filter' : 'Nothing in the staging queue yet'}</strong><span>{queueReels.length ? 'Choose another queue filter to see other items.' : 'Add a raw Reel to generate its algorithm package when you’re ready.'}</span></div>}
        </div>
      </section>
    </>}
  </div>;
}

function ReelCard({ reel, account, publishing, deleting, onPublish, onDelete }: {
  reel: InstagramReel; account?: InstagramAccount; publishing: boolean; deleting: boolean;
  onPublish: () => void; onDelete: () => void;
}) {
  const busy = publishing || ['processing', 'preparing', 'optimizing', 'publishing'].includes(reel.status);
  return <div className="instagram-queue-row">
    <div className="instagram-reel-file"><span className="instagram-file-icon"><Instagram size={15} /></span><div><strong>{reel.filename}</strong><small>{new Date(reel.createdAt).toLocaleString()}</small>{reel.error && <small className="instagram-error">{reel.error}</small>}</div></div>
    <span className={`omes-status ${reel.status === 'failed' ? 'omes-failed' : ''}`}>{reel.status}</span>
    {reel.status === 'staged' ? <button className="button button-secondary instagram-publish-button" disabled={!account || busy} onClick={onPublish}>{busy ? <><LoaderCircle size={13} className="spin" /> Working…</> : 'Optimize & Publish Reel Now'}</button> : <span className="small-muted">{busy ? (reel.status === 'processing' || reel.status === 'preparing' ? 'Preparing Reel for publishing…' : 'AI package & Graph publish running') : reel.status === 'failed' ? 'Restage to retry' : 'Done'}</span>}
    {['staged', 'failed'].includes(reel.status) && <button className="button button-secondary instagram-delete-button" disabled={deleting || busy} onClick={onDelete} aria-label={`Delete ${reel.filename}`}>{deleting ? <LoaderCircle size={14} className="spin" /> : <><Trash2 size={14} /> Remove</>}</button>}
  </div>;
}

function InsightCard({ icon, label, value, loading }: { icon: ReactNode; label: string; value: string; loading: boolean }) {
  return <article className="instagram-insight-card"><span className="instagram-insight-icon">{icon}</span><div><small>{label}</small><strong>{loading ? '…' : value}</strong></div></article>;
}

function formatMetric(value: number | null | undefined) {
  return typeof value === 'number' && Number.isFinite(value) ? new Intl.NumberFormat().format(value) : '—';
}

function formatSignedMetric(value: number | null | undefined) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${new Intl.NumberFormat().format(value)}`;
}
