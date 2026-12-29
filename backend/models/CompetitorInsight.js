import mongoose from 'mongoose';

const CompetitorSourceSchema = new mongoose.Schema({
  channel_id: { type: String, required: true },
  auto_discovered: { type: Boolean, default: false },
  last_discovery_at: { type: Date, default: null },
  source: { type: String, enum: ['auto', 'manual'], default: 'manual' },
  channel_title: { type: String, default: '' },
  average_views: { type: Number, default: 0 },
  recent_video_count: { type: Number, default: 0 },
  views_per_hour: { type: Number, default: 0 },
  last_video_published_at: { type: Date, default: null }
}, { _id: false });

const CompetitorInsightSchema = new mongoose.Schema({
  channel_id: { type: String, required: true, index: true },
  record_type: { type: String, enum: ['config', 'analysis'], required: true },
  fetched_at: { type: Date, default: null },
  niche: { type: String, default: '' },
  seed_keywords: { type: [String], default: [] },
  competitor_channel_ids: { type: [String], default: [] },
  manual_competitor_channel_ids: { type: [String], default: [] },
  competitor_sources: { type: [CompetitorSourceSchema], default: [] },
  auto_discover_competitors: { type: Boolean, default: true },
  last_discovery_at: { type: Date, default: null },
  last_discovery_attempt_at: { type: Date, default: null },
  auto_apply_seo: { type: Boolean, default: true },
  auto_apply_metadata: { type: Boolean, default: false },
  minimum_outlier_views: { type: Number, min: 0, max: 1000000000, default: 1000 },
  last_metadata_change_at: { type: Date, default: null },
  cooldown_days: { type: Number, min: 14, max: 30, default: 14 },
  seo_rules: { type: [mongoose.Schema.Types.Mixed], default: [] },
  last_successful_scan_date_ist: { type: String, default: '' },
  last_scan_attempt_at: { type: Date, default: null },
  analysis_status: { type: String, enum: ['idle', 'running', 'completed', 'failed'], default: 'idle' },
  analysis_started_at: { type: Date, default: null },
  analysis_error: { type: String, default: '' },
  report: { type: mongoose.Schema.Types.Mixed, default: null }
}, { timestamps: true, collection: 'competitor_insights', minimize: false });

CompetitorInsightSchema.index(
  { channel_id: 1, fetched_at: -1 },
  { name: 'competitor_channel_fetched_at' }
);
CompetitorInsightSchema.index(
  { channel_id: 1 },
  {
    unique: true,
    partialFilterExpression: { record_type: 'config' },
    name: 'one_competitor_config_per_channel'
  }
);

export default mongoose.model('CompetitorInsight', CompetitorInsightSchema);
