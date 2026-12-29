import mongoose from 'mongoose';

const CompetitorInsightSchema = new mongoose.Schema({
  channel_id: { type: String, required: true, index: true },
  record_type: { type: String, enum: ['config', 'analysis'], required: true },
  fetched_at: { type: Date, default: null },
  niche: { type: String, default: '' },
  seed_keywords: { type: [String], default: [] },
  competitor_channel_ids: { type: [String], default: [] },
  auto_apply_seo: { type: Boolean, default: true },
  auto_apply_metadata: { type: Boolean, default: false },
  last_metadata_change_at: { type: Date, default: null },
  cooldown_days: { type: Number, min: 14, max: 30, default: 14 },
  seo_rules: { type: [mongoose.Schema.Types.Mixed], default: [] },
  analysis_status: { type: String, enum: ['idle', 'queued', 'running', 'completed', 'failed'], default: 'idle' },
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
