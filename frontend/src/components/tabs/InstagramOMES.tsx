import { useCallback, useEffect, useMemo, useState, type ChangeEvent, type FormEvent } from 'react';
import { Check, Clock3, ExternalLink, Instagram, LoaderCircle, LockKeyhole, LogOut, Save, Sparkles, UploadCloud } from 'lucide-react';
import { API_URL, api } from '../../lib/api';
import { useApp } from '../../context/AppContext';

type InstagramLanguage = 'Hindi' | 'Hinglish' | 'Marathi' | 'English';
type InstagramAccount = {
  _id: string;
  instagramAccountId: string;
  username: string;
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
  status: 'staged' | 'optimizing' | 'publishing' | 'published' | 'failed';
  algorithmPackage: InstagramPackage;
  publishedUrl: string;
  publishedAt?: string;
  error?: string;
  createdAt: string;
};

const emptyDna = {
  niche: '',
  language: 'Hindi' as InstagramLanguage,
  toneAndStyle: '',
  fixedFooter: '',
  coreHashtags: '',
  scheduleTimesIst: '',
  enabled: false
};

export function InstagramOMES() {
  const { setNotice } = useApp();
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
  const [staging, setStaging] = useState(false);
  const [publishingId, setPublishingId] = useState('');
  const [videoUrl, setVideoUrl] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);

  const account = useMemo(() => accounts.find((item) => item.instagramAccountId === accountId), [accounts, accountId]);
  const activeReels = useMemo(() => reels.filter((reel) => reel.accountId === account?._id), [reels, account]);
  const stagedReels = activeReels.filter((reel) => reel.status !== 'published');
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
      : connected[0]?.instagramAccountId || '');
  }, []);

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
      scheduleTimesIst: (account.scheduleTimesIst || []).join(', '),
      enabled: account.enabled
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
        coreHashtags: dna.coreHashtags.split(',').map((tag) => tag.trim().replace(/^#/, '')).filter(Boolean),
        scheduleTimesIst: dna.scheduleTimesIst.split(',').map((time) => time.trim()).filter(Boolean)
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
      setNotice(result.publishedUrl ? `Reel published: ${result.publishedUrl}` : 'Reel published successfully.');
    } catch (error) {
      await refresh().catch(() => undefined);
      setNotice(error instanceof Error ? error.message : 'Could not optimize and publish this Reel.');
    } finally {
      setPublishingId('');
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
        <div className="eyebrow"><span className="eyebrow-line" /> INSTAGRAM OMES & REELS ALGORITHM ENGINE</div>
        <h1>Make every Reel ready to publish<span className="heading-period">.</span></h1>
        <p className="page-subtitle">A dedicated Instagram workflow. Your YouTube Channel DNA and OMES remain separate.</p>
      </div>
      <div className="instagram-header-actions"><div className="channel-lock"><Instagram size={15} /> INSTAGRAM ONLY</div><button className="button button-secondary" onClick={lock}><LogOut size={14} /> Lock session</button></div>
    </div>

    <section className="panel form-panel instagram-panel">
      <div className="section-heading">
        <div><span className="section-kicker">01 — INSTAGRAM ACCOUNT & ALGORITHM DNA</span><h2>Account voice and publishing rules</h2></div>
        <span className="locked-badge"><LockKeyhole size={12} /> ACCOUNT SCOPED</span>
      </div>
      <div className="instagram-connect-row">
        <div className="instagram-account-summary">
          <span className="instagram-account-icon"><Instagram size={17} /></span>
          <div><strong>{account ? `@${account.username}` : 'No Instagram account connected'}</strong><small>Professional Creator or Business account</small></div>
        </div>
        <div className="instagram-account-actions">
          {accounts.length > 1 && <label className="field instagram-account-select"><span>Account</span><select value={accountId} onChange={(event) => setAccountId(event.target.value)}>{accounts.map((item) => <option key={item._id} value={item.instagramAccountId}>@{item.username}</option>)}</select></label>}
          <button className="button button-secondary" onClick={connectAccount} disabled={connecting}>{connecting ? <LoaderCircle size={14} className="spin" /> : <Instagram size={14} />}{connecting ? 'Connecting…' : account ? 'Connect another account' : 'Connect Instagram'}</button>
        </div>
      </div>
      {account && <form onSubmit={saveDna}>
        <div className="form-grid instagram-form-grid">
          <label className="field"><span>Niche</span><input value={dna.niche} onChange={(event) => setDna({ ...dna, niche: event.target.value })} placeholder="e.g. devotional stories, food, fitness" /></label>
          <label className="field"><span>Caption language</span><select value={dna.language} onChange={(event) => setDna({ ...dna, language: event.target.value as InstagramLanguage })}><option>Hindi</option><option>Hinglish</option><option>Marathi</option><option>English</option></select></label>
          <label className="field field-wide"><span>Caption style</span><textarea rows={2} value={dna.toneAndStyle} onChange={(event) => setDna({ ...dna, toneAndStyle: event.target.value })} placeholder="Describe the voice, tone, pacing, and audience." /></label>
          <label className="field field-wide"><span>Locked account footer <small>Appended to every generated caption</small></span><textarea rows={2} value={dna.fixedFooter} onChange={(event) => setDna({ ...dna, fixedFooter: event.target.value })} placeholder="e.g. Jai Maa Bhavani! Har Har Mahadev!" /></label>
          <label className="field"><span>Core hashtags <small>Comma separated</small></span><input value={dna.coreHashtags} onChange={(event) => setDna({ ...dna, coreHashtags: event.target.value })} placeholder="your-niche, brand-name" /></label>
          <label className="field"><span>Daily IST publish slots <small>HH:MM, comma separated</small></span><input value={dna.scheduleTimesIst} onChange={(event) => setDna({ ...dna, scheduleTimesIst: event.target.value })} placeholder="11:00, 19:30" /></label>
          <label className="instagram-schedule-toggle"><span><strong>Enable scheduled optimization</strong><small>Publish the oldest staged Reel at an available IST slot.</small></span><button type="button" className={`switch ${dna.enabled ? 'switch-on' : ''}`} role="switch" aria-checked={dna.enabled} onClick={() => setDna({ ...dna, enabled: !dna.enabled })}><span /></button></label>
        </div>
        <div className="form-actions instagram-actions"><span className="save-hint">{account.enabled && <><Check size={14} /> Scheduled publishing enabled</>}</span><button className="button button-primary" disabled={saving}>{saving ? 'Saving…' : <><Save size={15} /> Save Instagram DNA</>}</button></div>
      </form>}
    </section>

    <section className="panel form-panel instagram-panel">
      <div className="section-heading">
        <div><span className="section-kicker">02 — RAW REEL STAGING (NO TITLE/CAPTION NEEDED)</span><h2>Queue an uncaptioned video</h2></div>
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
        <div className="form-actions instagram-actions"><span className="save-hint">{stagedReels.length ? `${stagedReels.length} Reel${stagedReels.length === 1 ? '' : 's'} staged` : 'Your staged queue is empty'}</span><button className="button button-primary" disabled={!account || staging}>{staging ? <><LoaderCircle size={14} className="spin" /> Staging…</> : <><UploadCloud size={15} /> Stage raw Reel</>}</button></div>
      </form>
      <div className="instagram-reel-list">
        {stagedReels.length ? stagedReels.map((reel) => <ReelCard key={reel._id} reel={reel} account={account} publishing={publishingId === reel._id} onPublish={() => optimizeAndPublish(reel)} />) :
          <div className="instagram-empty"><span className="empty-icon"><UploadCloud size={17} /></span><strong>Nothing in the staging queue yet</strong><span>Add a raw Reel to generate its algorithm package when you’re ready.</span></div>}
      </div>
    </section>

    <section className="panel form-panel instagram-panel">
      <div className="section-heading">
        <div><span className="section-kicker">03 — INSTAGRAM REELS ALGORITHM BLUEPRINT & LIVE STATUS</span><h2>Generated blueprint and recent publishing</h2></div>
        <span className="timezone-badge"><Clock3 size={13} /> IST WINDOWS</span>
      </div>
      <div className="instagram-blueprints">
        {activeReels.filter((reel) => reel.algorithmPackage?.hook).slice(0, 3).map((reel) => <BlueprintCard key={reel._id} reel={reel} />)}
        {!activeReels.some((reel) => reel.algorithmPackage?.hook) && <div className="instagram-empty"><span className="empty-icon"><Sparkles size={17} /></span><strong>Algorithm blueprint appears here</strong><span>Optimize a staged Reel to preview its hook, caption, hashtag set, and recommended window.</span></div>}
      </div>
      <div className="instagram-history-heading"><span className="section-kicker">RECENT PUBLISHED REELS</span><span className="small-muted">{publishedReels.length} published</span></div>
      {publishedReels.length ? <div className="instagram-history">{publishedReels.slice(0, 10).map((reel) => <div className="instagram-history-row" key={reel._id}>
        <div><strong>{reel.filename}</strong><small>{reel.publishedAt ? new Date(reel.publishedAt).toLocaleString() : 'Published'}</small></div>
        <span className="omes-status omes-completed">PUBLISHED</span>
        {reel.publishedUrl && <a className="instagram-open-link" href={reel.publishedUrl} target="_blank" rel="noreferrer" aria-label="Open published Reel"><ExternalLink size={14} /></a>}
      </div>)}</div> : <div className="instagram-empty instagram-history-empty"><strong>No published Reels yet</strong><span>Successfully published videos will appear here.</span></div>}
    </section>
  </div>;
}

function ReelCard({ reel, account, publishing, onPublish }: {
  reel: InstagramReel; account?: InstagramAccount; publishing: boolean; onPublish: () => void;
}) {
  const busy = publishing || ['optimizing', 'publishing'].includes(reel.status);
  return <div className="instagram-queue-row">
    <div className="instagram-reel-file"><span className="instagram-file-icon"><Instagram size={15} /></span><div><strong>{reel.filename}</strong><small>{new Date(reel.createdAt).toLocaleString()}</small>{reel.error && <small className="instagram-error">{reel.error}</small>}</div></div>
    <span className={`omes-status ${reel.status === 'failed' ? 'omes-failed' : ''}`}>{reel.status}</span>
    {reel.status === 'staged' ? <button className="button button-secondary instagram-publish-button" disabled={!account || busy} onClick={onPublish}>{busy ? <><LoaderCircle size={13} className="spin" /> Working…</> : 'Optimize & Publish Reel Now'}</button> : <span className="small-muted">{busy ? 'AI package & Graph publish running' : reel.status === 'failed' ? 'Restage to retry' : 'Done'}</span>}
  </div>;
}

function BlueprintCard({ reel }: { reel: InstagramReel }) {
  const blueprint = reel.algorithmPackage;
  return <article className="instagram-blueprint-card">
    <div className="instagram-blueprint-top"><div><span className="section-kicker">ALGORITHM PACKAGE</span><strong>{reel.filename}</strong></div><span className={`omes-status ${reel.status === 'published' ? 'omes-completed' : ''}`}>{reel.status}</span></div>
    <div className="instagram-blueprint-hook"><span>01 / SCROLL-STOP HOOK</span><strong>{blueprint.hook}</strong></div>
    <div className="instagram-blueprint-copy"><span>02 / CAPTION</span><p>{blueprint.caption}</p></div>
    <div className="instagram-hashtags">{blueprint.hashtags.map((tag) => <span key={tag}>#{tag}</span>)}</div>
    <div className="instagram-blueprint-details"><div><span>ALT-TEXT</span><p>{blueprint.altText}</p></div><div><span>FIRST-COMMENT CTA</span><p>{blueprint.firstComment}</p></div><div><span>BEST POSTING WINDOW</span><p>{blueprint.bestPostingWindow}</p></div></div>
    {reel.publishedUrl && <a className="instagram-published-link" href={reel.publishedUrl} target="_blank" rel="noreferrer">View published Reel <ExternalLink size={13} /></a>}
  </article>;
}
