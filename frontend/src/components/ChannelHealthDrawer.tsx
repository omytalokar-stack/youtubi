import { AlertCircle, CheckCheck, Clock3, Instagram, RefreshCw, X, Youtube } from 'lucide-react';
import type { ChannelHealth, NotificationSummary } from '../types';

type Props = {
  summary: NotificationSummary | null;
  loading: boolean;
  error: string;
  onClose: () => void;
  onRefresh: () => void;
  onMarkAllRead: () => void;
  unreadCount: number;
};

function formatIstDate(value: string | null): string {
  if (!value) return 'Not available';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Not available';
  return `${new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short'
  }).format(date)} IST`;
}

function StatusBadge({ channel }: { channel: ChannelHealth }) {
  const label = channel.status === 'error'
    ? 'Action needed'
    : channel.status === 'warning' ? 'In progress'
      : channel.status === 'expired' ? 'No recent alert' : 'Healthy';
  return <span className={`health-status health-status-${channel.status}`}>{label}</span>;
}

export function ChannelHealthDrawer({
  summary, loading, error, onClose, onRefresh, onMarkAllRead, unreadCount
}: Props) {
  return <div className="health-backdrop" onMouseDown={(event) => {
    if (event.target === event.currentTarget) onClose();
  }}>
    <section className="health-drawer" role="dialog" aria-modal="true" aria-labelledby="health-title">
      <header className="health-drawer-header">
        <div>
          <span className="section-kicker">SYSTEM & CHANNEL HEALTH</span>
          <h2 id="health-title">Channel Health & Alerts</h2>
        </div>
        <button className="health-icon-button" type="button" aria-label="Close alerts" onClick={onClose}>
          <X size={17} />
        </button>
      </header>

      <div className="health-toolbar">
        <button className="button button-secondary" type="button" onClick={onMarkAllRead} disabled={!unreadCount}>
          <CheckCheck size={14} /> Mark all read
        </button>
        <button className="button button-secondary" type="button" onClick={onRefresh} disabled={loading}>
          <RefreshCw size={14} className={loading ? 'spin' : ''} /> Refresh
        </button>
      </div>

      <div className="health-drawer-body">
        {summary && <div className="health-summary" aria-live="polite">
          <span className="health-summary-icon"><AlertCircle size={16} /></span>
          <div>{summary.overallSummary.map((line, index) => <p key={`${index}-${line}`}>{line}</p>)}</div>
        </div>}
        {error && <div className="health-load-error" role="alert">
          Could not refresh channel health: {error}
        </div>}
        {!summary && loading && <div className="health-empty"><RefreshCw size={17} className="spin" /> Loading channel health…</div>}
        {!summary && !loading && !error && <div className="health-empty">No channel health data available yet.</div>}

        {summary && <div className="health-channel-list">
          <div className="health-list-heading">
            <h3>Connected channels</h3>
            <span>{summary.channels.length} total</span>
          </div>
          {summary.channels.length === 0
            ? <div className="health-empty">No connected YouTube or Instagram channels.</div>
            : summary.channels.map((channel) => {
              const PlatformIcon = channel.platform === 'youtube' ? Youtube : Instagram;
              return <article className={`health-channel-card health-card-${channel.status}`} key={channel.id}>
                <div className="health-channel-heading">
                  <span className={`health-platform-icon health-platform-${channel.platform}`}><PlatformIcon size={16} /></span>
                  <div className="health-channel-name">
                    <strong title={channel.name}>{channel.name}</strong>
                    <small>{channel.platform === 'youtube' ? 'YouTube' : 'Instagram'} · {channel.publishStatus.replaceAll('-', ' ')}</small>
                  </div>
                  <StatusBadge channel={channel} />
                </div>
                <div className="health-channel-times">
                  <div><Clock3 size={13} /><span><small>Last upload</small><strong>{formatIstDate(channel.lastUploadAt)}</strong></span></div>
                  <div><Clock3 size={13} /><span><small>Next scheduled</small><strong>{formatIstDate(channel.nextScheduledAt)}</strong></span></div>
                </div>
                {channel.message && <p className={`health-channel-message health-message-${channel.status}`}>{channel.message}</p>}
              </article>;
            })}
        </div>}
        {summary && <p className="health-updated">Last checked {formatIstDate(summary.generatedAt)}</p>}
      </div>
    </section>
  </div>;
}
