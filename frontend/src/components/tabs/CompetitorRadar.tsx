import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, Check, Clock3, Eye, LoaderCircle, LockKeyhole, Radar, RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { api } from '../../lib/api';
import type { CompetitorConfig, CompetitorCooldown, CompetitorReport } from '../../types';

type InsightsResponse = {
  config: CompetitorConfig;
  analysis_status: CompetitorConfig['analysis_status'];
  analysis_error: string;
  latest: CompetitorReport | null;
  cooldown: CompetitorCooldown;
};
type ConfigResponse = { config: CompetitorConfig; cooldown: CompetitorCooldown };
type ChoiceKey = 'topics' | 'hooks' | 'titles' | 'tags';
type Choices = Record<ChoiceKey, string[]>;
const emptyChoices: Choices = { topics: [], hooks: [], titles: [], tags: [] };

function splitList(value: string): string[] {
  return [...new Set(value.split(/[\n,]+/).map((part) => part.trim()).filter(Boolean))];
}

function formatNumber(value: number): string {
  return Intl.NumberFormat('en-IN', { notation: value >= 1_000_000 ? 'compact' : 'standard', maximumFractionDigits: 1 }).format(value);
}

export function CompetitorRadar() {
  const { channelId, channels, setNotice } = useApp();
  const [config, setConfig] = useState<CompetitorConfig | null>(null);
  const [cooldown, setCooldown] = useState<CompetitorCooldown | null>(null);
  const [report, setReport] = useState<CompetitorReport | null>(null);
  const [analysisStatus, setAnalysisStatus] = useState<CompetitorConfig['analysis_status']>('idle');
  const [analysisError, setAnalysisError] = useState('');
  const [niche, setNiche] = useState('');
  const [keywords, setKeywords] = useState('');
  const [competitors, setCompetitors] = useState('');
  const [autoDiscoverCompetitors, setAutoDiscoverCompetitors] = useState(true);
  const [autoApplySeo, setAutoApplySeo] = useState(true);
  const [autoApplyMetadata, setAutoApplyMetadata] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savingAutomation, setSavingAutomation] = useState<
    'auto_discover_competitors' | 'auto_apply_seo' | 'auto_apply_metadata' | null
  >(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyingMetadata, setApplyingMetadata] = useState(false);
  const [error, setError] = useState('');
  const [choices, setChoices] = useState<Choices>(emptyChoices);
  const channelTitle = channels.find((item) => item.channelId === channelId)?.channelTitle || 'this channel';

  const load = useCallback(async (force = false) => {
    if (!channelId) return;
    try {
      const [configResponse, insights] = await Promise.all([
        api<ConfigResponse>(`/competitors/${encodeURIComponent(channelId)}/config`, undefined, { forceRefresh: force }),
        api<InsightsResponse>(`/competitors/${encodeURIComponent(channelId)}/insights`, undefined, { forceRefresh: force })
      ]);
      setConfig(configResponse.config);
      setCooldown(insights.cooldown || configResponse.cooldown);
      setReport(insights.latest);
      setAnalysisStatus(insights.analysis_status);
      setAnalysisError(insights.analysis_error || '');
      setNiche(configResponse.config.niche || '');
      setKeywords((configResponse.config.seed_keywords || []).join(', '));
      setCompetitors((
        configResponse.config.manual_competitor_channel_ids ?? configResponse.config.competitor_channel_ids ?? []
      ).join('\n'));
      setAutoDiscoverCompetitors(configResponse.config.auto_discover_competitors !== false);
      setAutoApplySeo(configResponse.config.auto_apply_seo !== false);
      setAutoApplyMetadata(configResponse.config.auto_apply_metadata === true);
      setError('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load competitor intelligence.');
    } finally {
      setLoading(false);
    }
  }, [channelId]);

  useEffect(() => {
    setLoading(true);
    setReport(null);
    setConfig(null);
    setCooldown(null);
    setAnalysisStatus('idle');
    setChoices(emptyChoices);
    void load(true);
  }, [channelId, load]);

  useEffect(() => {
    if (analysisStatus !== 'running') return undefined;
    const timer = window.setInterval(() => void load(true), 4000);
    return () => window.clearInterval(timer);
  }, [analysisStatus, load]);

  useEffect(() => {
    setChoices(emptyChoices);
  }, [report?.fetched_at]);

  const isRunning = analysisStatus === 'running';
  const selectedCount = useMemo(() => Object.values(choices).reduce((sum, items) => sum + items.length, 0), [choices]);

  async function saveConfig() {
    if (!channelId) return;
    setSaving(true);
    setError('');
    try {
      const response = await api<{ config: CompetitorConfig }>(`/competitors/${encodeURIComponent(channelId)}/config`, {
        method: 'POST',
        body: JSON.stringify({
          niche,
          seed_keywords: splitList(keywords),
          competitor_channel_ids: splitList(competitors),
          auto_discover_competitors: autoDiscoverCompetitors
        })
      });
      setConfig(response.config);
      setCompetitors((response.config.manual_competitor_channel_ids || []).join('\n'));
      setNotice(response.config.auto_discover_competitors
        ? 'Manual pins saved; auto-discovery will keep this channel’s competitor list fresh.'
        : 'Manual competitors saved for this channel.');
      await load(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save this channel’s competitor settings.');
    } finally {
      setSaving(false);
    }
  }

  async function updateAutomationFlag(
    flag: 'auto_discover_competitors' | 'auto_apply_seo' | 'auto_apply_metadata',
    enabled: boolean
  ) {
    if (!channelId) return;
    setSavingAutomation(flag);
    setError('');
    try {
      const response = await api<{ config: CompetitorConfig }>(`/competitors/${encodeURIComponent(channelId)}/config`, {
        method: 'POST',
        body: JSON.stringify({ [flag]: enabled })
      });
      setConfig(response.config);
      setAutoDiscoverCompetitors(response.config.auto_discover_competitors !== false);
      setAutoApplySeo(response.config.auto_apply_seo !== false);
      setAutoApplyMetadata(response.config.auto_apply_metadata === true);
      setNotice(enabled ? 'Competitor automation enabled for this channel.' : 'Competitor automation disabled for this channel.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save this channel’s automation setting.');
      await load(true);
    } finally {
      setSavingAutomation(null);
    }
  }

  async function discoverNow() {
    if (!channelId) return;
    setDiscovering(true);
    setError('');
    try {
      const result = await api<{
        config: CompetitorConfig;
        discovered: string[];
        cached: boolean;
      }>(`/competitors/${encodeURIComponent(channelId)}/discover`, { method: 'POST', body: '{}' });
      setConfig(result.config);
      setCompetitors((result.config.manual_competitor_channel_ids || []).join('\n'));
      setNotice(result.cached
        ? 'Recent discovery results are still fresh; showing the saved competitor pool.'
        : `Auto-discovery found ${result.discovered.length} active competitor${result.discovered.length === 1 ? '' : 's'}.`);
      await load(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not discover competitors for this channel.');
    } finally {
      setDiscovering(false);
    }
  }

  async function runAnalysis() {
    if (!channelId) return;
    setAnalyzing(true);
    setError('');
    try {
      await api(`/competitors/${encodeURIComponent(channelId)}/analyze`, { method: 'POST', body: '{}' });
      setAnalysisStatus('running');
      setNotice('Competitor scan started for this channel.');
      await load(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not start competitor analysis.');
    } finally {
      setAnalyzing(false);
    }
  }

  function toggleChoice(key: ChoiceKey, value: string) {
    setChoices((current) => ({
      ...current,
      [key]: current[key].includes(value)
        ? current[key].filter((item) => item !== value)
        : [...current[key], value]
    }));
  }

  async function applySelected() {
    if (!channelId || !selectedCount) return;
    setApplying(true);
    setError('');
    try {
      await api(`/competitors/${encodeURIComponent(channelId)}/apply-seo`, {
        method: 'POST',
        body: JSON.stringify({
          suggested_topics: choices.topics,
          script_hook_tweaks: choices.hooks,
          title_patterns: choices.titles,
          tags: choices.tags
        })
      });
      setNotice('Selected ideas were added to this channel’s isolated SEO rules.');
      setChoices(emptyChoices);
      await load(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not apply selected SEO rules.');
    } finally {
      setApplying(false);
    }
  }

  async function applyMetadataSuggestion() {
    const metadataChange = report?.adaptations.proposed_channel_metadata_change.metadata_change;
    if (!channelId || !metadataChange?.coreTags.length || !cooldown?.eligible_to_apply) return;
    setApplyingMetadata(true);
    setError('');
    try {
      const result = await api<{ cooldown: CompetitorCooldown }>(`/competitors/${encodeURIComponent(channelId)}/apply-seo`, {
        method: 'POST',
        body: JSON.stringify({ metadata_change: metadataChange })
      });
      setCooldown(result.cooldown);
      setNotice('Suggested core tags were applied to this channel’s metadata blueprint.');
      await load(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not apply the metadata setting.');
      await load(true);
    } finally {
      setApplyingMetadata(false);
    }
  }

  function removeCompetitor(id: string) {
    setCompetitors((current) => splitList(current).filter((value) => value !== id).join('\n'));
  }

  if (!channelId) return <div className="setup-state"><div className="setup-orb"><Radar size={24} /></div><h1>Select a channel<span className="heading-period">.</span></h1><p>Competitor intelligence is isolated to the selected YouTube channel.</p></div>;

  return <div className="page-stack">
    <div className="page-heading-row">
      <div><div className="eyebrow"><span className="eyebrow-line" /> CHANNEL-SCOPED RESEARCH</div><h1>Competitor Radar<span className="heading-period">.</span></h1><p className="page-subtitle">Find public outliers and adapt their winning patterns to <strong>{channelTitle}</strong>—never copy blindly.</p></div>
      <button className="button button-secondary" type="button" onClick={() => void load(true)} disabled={loading}><RefreshCw size={14} /> Refresh</button>
    </div>

    {error && <div className="competitor-error" role="alert"><AlertCircle size={16} />{error}</div>}
    {loading && !config ? <div className="competitor-loading"><LoaderCircle size={20} className="spin" /> Loading channel intelligence…</div> : <>
      <section className="panel competitor-manager">
        <div className="section-heading"><div><span className="section-kicker">01 — RESEARCH SCOPE</span><h2>Competitor manager</h2></div><span className="locked-badge"><LockKeyhole size={12} /> {config?.competitor_channel_ids.length || 0} / 10 ACTIVE</span></div>
        <p className="small-muted">Only this selected channel’s niche, keywords, and competitors are stored together. Pin up to 10 YouTube channel IDs or @handles; auto-discovery can fill and rotate the rest.</p>
        <div className="competitor-config-grid">
          <label className="field"><span>Channel niche</span><input value={niche} onChange={(event) => setNiche(event.target.value)} placeholder="e.g. Indian history" maxLength={200} /></label>
          <label className="field"><span>Seed keywords <small>Comma separated</small></span><input value={keywords} onChange={(event) => setKeywords(event.target.value)} placeholder="history, biographies, India" /></label>
          <label className="field competitor-list-field"><span>Manual competitor pins <small>optional · one ID or @handle per line</small></span><textarea rows={4} value={competitors} onChange={(event) => setCompetitors(event.target.value)} placeholder="@creator or UCxxxxxxxxxxxxxxxxxxxxxx" /></label>
        </div>
        <div className="competitor-auto-options">
          <label className="competitor-auto-toggle"><input type="checkbox" role="switch" checked={autoDiscoverCompetitors} disabled={savingAutomation !== null} onChange={(event) => void updateAutomationFlag('auto_discover_competitors', event.target.checked)} /><span><strong>Auto-discover rising competitors</strong><small>Refreshes this channel’s unpinned competitor pool every 3 days; recent results are reused between searches.</small></span></label>
          <label className="competitor-auto-toggle"><input type="checkbox" role="switch" checked={autoApplySeo} disabled={savingAutomation !== null} onChange={(event) => void updateAutomationFlag('auto_apply_seo', event.target.checked)} /><span><strong>Auto-apply SEO rules</strong><small>Nightly scans save validated topics, hooks, title patterns, and tags to this channel’s isolated rules.</small></span></label>
          <label className="competitor-auto-toggle"><input type="checkbox" role="switch" checked={autoApplyMetadata} disabled={savingAutomation !== null} onChange={(event) => void updateAutomationFlag('auto_apply_metadata', event.target.checked)} /><span><strong>Auto-apply metadata after cooldown</strong><small>Nightly scans add validated core tags to this channel’s live YouTube keywords after the 14–30 day cooldown. Description and publishing settings are unchanged.</small></span></label>
        </div>
        {Boolean(config?.competitor_channel_ids.length) && <div className="competitor-pills">{config?.competitor_channel_ids.map((id) => {
          const source = config.competitor_sources?.find((item) => item.channel_id === id);
          const isManual = source?.source === 'manual' ||
            (!source && config.manual_competitor_channel_ids?.includes(id));
          return <span className="competitor-pill" key={id}>
            {source?.channel_title || id}
            <span className={`competitor-source-badge ${isManual ? 'manual' : 'auto'}`}>{isManual ? 'Manual' : 'Auto-discovered'}</span>
            {isManual && <button type="button" aria-label={`Remove ${id}`} onClick={() => removeCompetitor(id)}><Trash2 size={12} /></button>}
          </span>;
        })}</div>}
        <div className="competitor-manager-footer"><span className="small-muted">Last discovery: {config?.last_discovery_at ? new Date(config.last_discovery_at).toLocaleString() : 'not run yet'} · channel data remains isolated.</span><div className="competitor-manager-actions"><button className="button button-secondary" type="button" onClick={() => void discoverNow()} disabled={discovering || isRunning}><Sparkles size={14} />{discovering ? 'Discovering…' : 'Auto-discover now'}</button><button className="button button-primary" type="button" onClick={() => void saveConfig()} disabled={saving}><Check size={14} />{saving ? 'Saving…' : 'Save settings'}</button></div></div>
      </section>

      <section className="panel competitor-outliers">
        <div className="section-heading"><div><span className="section-kicker">02 — PUBLIC VIDEO SIGNALS</span><h2>Viral outliers</h2></div><button className="button button-secondary" type="button" onClick={() => void runAnalysis()} disabled={analyzing || isRunning || ((config?.competitor_channel_ids.length || 0) < 5 && !autoDiscoverCompetitors)}><Radar size={14} />{analyzing || isRunning ? 'Scanning…' : 'Run scan'}</button></div>
        <p className="small-muted">Videos are flagged at 3× the competitor’s recent average or by strong recent view velocity. Gemini analyzes flagged thumbnails only.</p>
        {analysisStatus === 'failed' && <div className="competitor-inline-error"><AlertCircle size={14} />{analysisError || 'The latest scan failed.'}</div>}
        {isRunning && <div className="competitor-running"><LoaderCircle size={16} className="spin" /> Scanning sequentially; this can take a few minutes.</div>}
        {!isRunning && report?.viral_outliers.length === 0 && <div className="competitor-empty"><Eye size={18} /><span>No viral outliers in this scan. Try again after more competitor videos are published.</span></div>}
        {!isRunning && !report && analysisStatus !== 'failed' && <div className="competitor-empty"><Radar size={18} /><span>Pin competitors or leave the list empty; auto-discovery will find eligible channels before a scan.</span></div>}
        {report?.viral_outliers.map((video) => <article className="outlier-card" key={video.video_id}>
          <a className="outlier-image" href={`https://www.youtube.com/watch?v=${encodeURIComponent(video.video_id)}`} target="_blank" rel="noreferrer"><img src={video.thumbnail_url} alt="" loading="lazy" /></a>
          <div className="outlier-details">
            <div className="outlier-channel">{video.competitor_title} <span>·</span> {video.published_at_ist} IST</div>
            <a className="outlier-title" href={`https://www.youtube.com/watch?v=${encodeURIComponent(video.video_id)}`} target="_blank" rel="noreferrer">{video.title}</a>
            <div className="outlier-metrics"><span>{formatNumber(video.views)} views</span><strong>{video.baseline_multiplier.toFixed(1)}× avg</strong><span>baseline {formatNumber(video.baseline_average_views)}</span><span>{formatNumber(video.views_per_hour)}/hr</span></div>
            <p className="outlier-summary"><Sparkles size={13} />{video.breakdown?.why_it_went_viral || 'Flagged from public view velocity; Gemini breakdown unavailable for this item.'}</p>
            {video.breakdown && <div className="outlier-patterns"><span><b>Hook hypothesis</b>{video.breakdown.opening_hook_pattern}</span><span><b>Title</b>{video.breakdown.title_formula}</span><span><b>Thumbnail</b>{video.breakdown.thumbnail_style}</span>{video.breakdown.comment_sentiment && <span><b>Sampled comment tone</b>{video.breakdown.comment_sentiment}</span>}</div>}
          </div>
        </article>)}
        {report && <div className="competitor-data-note">{report.analysis_note}</div>}
        {report?.automation && <div className="competitor-automation-result"><strong>Nightly automation</strong><span>SEO: {report.automation.seo_status.replaceAll('_', ' ')}</span><span>Metadata: {report.automation.metadata_status.replaceAll('_', ' ')}</span>{report.automation.error && <span className="competitor-automation-error">{report.automation.error}</span>}</div>}
      </section>

      {report && <div className="competitor-actions-grid">
        <section className="panel adaptation-panel">
          <div className="section-heading"><div><span className="section-kicker">03 — CHANNEL-DNA ADAPTATION</span><h2>Actionable adaptations</h2></div><span className="locked-badge"><Sparkles size={12} /> OPT-IN</span></div>
          <p className="small-muted">Select ideas to add to this channel’s isolated SEO rules. This does not edit publish schedules or run an upload.</p>
          <ChoiceList title="Winning topic ideas" items={report.adaptations.suggested_topics} selected={choices.topics} onToggle={(value) => toggleChoice('topics', value)} />
          <ChoiceList title="Script hook tweaks" items={report.adaptations.script_hook_tweaks} selected={choices.hooks} onToggle={(value) => toggleChoice('hooks', value)} />
          <ChoiceList title="Title patterns" items={report.adaptations.seo_rule_updates.title_patterns} selected={choices.titles} onToggle={(value) => toggleChoice('titles', value)} />
          <ChoiceList title="Cumulative tags" items={report.adaptations.seo_rule_updates.cumulative_tags.slice(0, 12)} selected={choices.tags} onToggle={(value) => toggleChoice('tags', value)} />
          {Boolean(config?.seo_rules?.length) && <div className="competitor-saved-rules"><strong>Previously applied channel rules</strong><span>{config?.seo_rules?.length} isolated rule set(s) saved</span>{config?.seo_rules?.slice(-3).map((rule) => <p key={rule.applied_at}>{[...rule.suggested_topics, ...rule.title_patterns].slice(0, 3).join(' · ') || rule.script_hook_tweaks.slice(0, 2).join(' · ') || rule.tags.slice(0, 4).join(', ')}</p>)}</div>}
          <div className="competitor-action-footer"><span className="small-muted">Suggested publish window: {report.winning_patterns.best_publish_window_ist || 'Not enough outliers yet'}</span><button className="button button-primary" type="button" onClick={() => void applySelected()} disabled={!selectedCount || applying}><Check size={14} />{applying ? 'Applying…' : 'Apply selected to SEO rules'}</button></div>
        </section>

        <section className="panel metadata-guardrail">
          <div className="section-heading"><div><span className="section-kicker">04 — METADATA SAFETY</span><h2>Channel metadata guardrail</h2></div></div>
          <div className={`cooldown-lock ${cooldown?.eligible_to_apply ? 'cooldown-ready' : ''}`}><LockKeyhole size={14} /><strong>{cooldown?.eligible_to_apply ? 'Cooldown clear' : `Cooldown Lock · ${cooldown?.days_remaining ?? 14}d remaining`}</strong><span>{cooldown?.cooldown_days || 14} day minimum</span></div>
          <div className="metadata-suggestion"><b>Description / positioning idea</b><p>{report.adaptations.proposed_channel_metadata_change.description_suggestion || 'A description suggestion will appear when a Gemini breakdown is available.'}</p></div>
          <div className="metadata-suggestion"><b>Suggested core metadata tags</b><p>{report.adaptations.proposed_channel_metadata_change.metadata_change?.coreTags.join(', ') || report.adaptations.proposed_channel_metadata_change.settings_suggestion || 'No metadata setting suggestion yet.'}</p></div>
          <div className="metadata-last-change"><Clock3 size={13} />{cooldown?.last_metadata_change_at ? `Last metadata setting change: ${new Date(cooldown.last_metadata_change_at).toLocaleDateString()}` : 'No metadata setting changes recorded by Competitor Radar.'}</div>
          <p className="metadata-footnote">The manual button updates this channel’s metadata blueprint. Nightly automation updates live YouTube channel keywords only; it never edits the description.</p>
          <button className="button button-secondary metadata-apply" type="button" onClick={() => void applyMetadataSuggestion()} disabled={!cooldown?.eligible_to_apply || !report.adaptations.proposed_channel_metadata_change.metadata_change?.coreTags.length || applyingMetadata}><LockKeyhole size={14} />{applyingMetadata ? 'Applying…' : cooldown?.eligible_to_apply ? 'Apply suggested metadata tags' : 'Locked until cooldown expires'}</button>
        </section>
      </div>}
    </>}
  </div>;
}

function ChoiceList({ title, items, selected, onToggle }: {
  title: string; items: string[]; selected: string[]; onToggle: (value: string) => void;
}) {
  if (!items.length) return null;
  return <div className="adaptation-choice-list"><strong>{title}</strong>{items.map((item) => <label key={item}><input type="checkbox" checked={selected.includes(item)} onChange={() => onToggle(item)} /><span>{item}</span></label>)}</div>;
}
