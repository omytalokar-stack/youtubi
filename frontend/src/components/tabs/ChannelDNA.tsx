import { useEffect, useState, type FormEvent } from 'react';
import { Check, LockKeyhole, Save } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import type { Profile } from '../../types';

type ChannelDNAForm = Omit<Profile, 'channelId' | 'channelTitle' | 'autoPublishEnabled' | 'publishTimeIst' | 'lastAutoPublishedDateIst'>;

const blank: ChannelDNAForm = {
  niche: '', language: 'Hindi', toneAndStyle: '', visualKeywordsPrefix: '',
  metadataBlueprint: { titleSuffix: '', fixedDescriptionFooter: '', coreTags: [] },
  automation: { enabled: false, scheduleHourIST: 10, scheduleMinuteIST: 0, privacyStatus: 'private', lastPublishedDateIST: '' }
};

export function ChannelDNA() {
  const { profile, brain, saveProfile, channels, channelId, setNotice } = useApp();
  const [form, setForm] = useState<ChannelDNAForm>(blank);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!profile) {
      setForm(blank);
      setSaved(false);
      return;
    }
    setForm({
      niche: profile.niche || '', language: profile.language || 'Hindi',
      toneAndStyle: profile.toneAndStyle || '', visualKeywordsPrefix: profile.visualKeywordsPrefix || '',
      metadataBlueprint: { titleSuffix: profile.metadataBlueprint?.titleSuffix || '', fixedDescriptionFooter: profile.metadataBlueprint?.fixedDescriptionFooter || '', coreTags: profile.metadataBlueprint?.coreTags || [] },
      automation: { ...blank.automation, ...profile.automation }
    });
  }, [profile]);
  function update<K extends keyof typeof form>(key: K, value: (typeof form)[K]) {
    setForm((current) => ({ ...current, [key]: value })); setSaved(false);
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); setSaving(true);
    try { await saveProfile(form); setSaved(true); }
    catch (error) { setNotice(error instanceof Error ? error.message : 'Could not save this channel blueprint.'); }
    finally { setSaving(false); }
  }
  const channelTitle = channels.find((item) => item.channelId === channelId)?.channelTitle;
  return <div className="page-stack">
    <div className="page-heading-row"><div><div className="eyebrow"><span className="eyebrow-line" /> CHANNEL DNA</div><h1>Set your creative compass<span className="heading-period">.</span></h1><p className="page-subtitle">A distinct creative blueprint for <strong>{channelTitle || 'your channel'}</strong>. Dimag keeps these rules attached to this channel.</p></div><div className="channel-lock"><LockKeyhole size={15} /> ISOLATED PROFILE</div></div>
    <form onSubmit={submit} className="dna-layout">
      <div className="dna-main">
        <section className="panel form-panel">
          <div className="section-heading"><div><span className="section-kicker">01 — IDENTITY</span><h2>Creative direction</h2></div><span className="step-count">01 <i>/ 03</i></span></div>
          <div className="form-grid">
            <label className="field"><span>Channel niche</span><input value={form.niche} onChange={(event) => update('niche', event.target.value)} placeholder="e.g. mindful productivity, Indian history" required /></label>
            <label className="field"><span>Content language</span><select value={form.language} onChange={(event) => update('language', event.target.value as Profile['language'])}><option>Hindi</option><option>Hinglish</option><option>Marathi</option><option>English</option></select></label>
            <label className="field field-wide"><span>Tone & style</span><textarea rows={3} value={form.toneAndStyle} onChange={(event) => update('toneAndStyle', event.target.value)} placeholder="Describe the voice, pacing, and personality your audience knows." /></label>
            <label className="field field-wide"><span>Visual search prefix <small>Optional</small></span><input value={form.visualKeywordsPrefix} onChange={(event) => update('visualKeywordsPrefix', event.target.value)} placeholder="e.g. warm cinematic India, documentary" /></label>
          </div>
        </section>
        <section className="panel form-panel">
          <div className="section-heading"><div><span className="section-kicker">02 — RECOGNITION</span><h2>Metadata blueprint</h2></div><span className="locked-badge"><LockKeyhole size={12} /> LOCKED FORMAT</span></div>
          <div className="form-grid">
            <label className="field"><span>Title suffix</span><input value={form.metadataBlueprint.titleSuffix} onChange={(event) => update('metadataBlueprint', { ...form.metadataBlueprint, titleSuffix: event.target.value })} placeholder="e.g. | Dimag Daily" /></label>
            <label className="field"><span>Core tags <small>Comma separated</small></span><input value={form.metadataBlueprint.coreTags.join(', ')} onChange={(event) => update('metadataBlueprint', { ...form.metadataBlueprint, coreTags: event.target.value.split(',').map((tag) => tag.trim()).filter(Boolean) })} placeholder="shorts, your-niche, brand" /></label>
            <label className="field field-wide"><span>Fixed description footer</span><textarea rows={3} value={form.metadataBlueprint.fixedDescriptionFooter} onChange={(event) => update('metadataBlueprint', { ...form.metadataBlueprint, fixedDescriptionFooter: event.target.value })} placeholder="A consistent channel signature or call to action." /></label>
          </div>
        </section>
        <section className="panel form-panel">
          <div className="section-heading"><div><span className="section-kicker">03 — UPLOAD DEFAULTS</span><h2>Default visibility</h2></div><span className="locked-badge"><LockKeyhole size={12} /> CHANNEL SCOPED</span></div>
          <div className="form-grid">
            <label className="field"><span>Upload visibility</span><select value={form.automation.privacyStatus} onChange={(event) => update('automation', { ...form.automation, privacyStatus: event.target.value as Profile['automation']['privacyStatus'] })}><option value="private">Private</option><option value="unlisted">Unlisted</option><option value="public">Public</option></select></label>
          </div>
        </section>
        <section className="panel form-panel">
          <div className="section-heading"><div><span className="section-kicker">04 — AUDIENCE LEARNING</span><h2>Format-specific audience signals</h2></div><span className="locked-badge"><LockKeyhole size={12} /> ANALYTICS-LED</span></div>
          <div className="experiment-grid">{[
            { key: 'shorts' as const, label: 'Shorts' },
            { key: 'longForm' as const, label: 'Long-form' }
          ].map(({ key, label }) => {
            const state = brain?.formatStates?.[key];
            const audience = state?.audienceProfile;
            return <div className="experiment-card" key={key}>
              <div className="experiment-card-heading"><strong>{label}</strong><span>LEVEL {state?.experimentLevel || 0}</span></div>
              <div className="experiment-detail"><b>Known audience</b><span>{[audience?.ageGroup, audience?.primaryRegion, audience?.primaryLanguage].filter(Boolean).join(' · ') || 'Waiting for available YouTube audience reports.'}</span></div>
              <div className="experiment-detail"><b>Peak viewing window</b><span>{audience?.peakActiveWindowIst ? `${audience.peakActiveWindowIst} IST` : 'Not available from the current connected reports.'}</span></div>
              <div className="experiment-detail"><b>External themes</b><span>{audience?.externalAudienceThemes?.join(', ') || 'Not inferred without supporting source data.'}</span></div>
            </div>;
          })}</div>
          <p className="page-subtitle">Shorts and long-form performance are benchmarked independently. Audience fields stay blank when YouTube does not provide reliable report data.</p>
        </section>
        <div className="form-actions"><span className="save-hint">{saved && <><Check size={14} /> Changes saved for this channel</>}</span><button className="button button-primary" disabled={saving || !channelId}>{saving ? 'Saving…' : <><Save size={15} /> Save channel DNA</>}</button></div>
      </div>
      <aside className="panel blueprint-preview"><div className="preview-top"><span className="section-kicker">LIVE BLUEPRINT</span><span className="preview-pulse" /></div><div className="preview-mark">✳</div><h3>{channelTitle || 'Your channel'}</h3><span className="preview-niche">{form.niche || 'Add your channel niche'}</span><div className="preview-separator" /><div className="preview-detail"><span>LANGUAGE</span><strong>{form.language}</strong></div><div className="preview-detail"><span>TONE</span><strong>{form.toneAndStyle || 'Not set yet'}</strong></div><div className="preview-detail"><span>DEFAULT VISIBILITY</span><strong className="capitalize">{form.automation.privacyStatus}</strong></div><div className="preview-footer"><LockKeyhole size={13} /> This blueprint only guides {channelTitle || 'this channel'}.</div></aside>
    </form>
  </div>;
}
