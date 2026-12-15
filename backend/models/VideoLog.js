import mongoose from 'mongoose';

const VideoLogSchema = new mongoose.Schema({
  channelId: { type: String, required: true, index: true },
  videoId: { type: String, required: true },
  topic: { type: String, default: '' },
  format: { type: String, enum: ['shorts', 'longForm'], default: 'shorts' },
  title: { type: String, required: true },
  hook: { type: String, default: '' },
  script: { type: String, default: '' },
  tags: { type: [String], default: [] },
  visualMediaIds: { type: [String], default: [] },
  privacyStatus: { type: String, enum: ['private', 'unlisted', 'public'], default: null },
  views: { type: Number, default: 0 },
  impressions: { type: Number, default: 0 },
  ctr: { type: Number, default: 0 },
  averageViewDuration: { type: Number, default: 0 },
  retention: { type: Number, default: 0 },
  uniqueViewers: { type: Number, default: 0 },
  choseToViewPct: { type: Number, default: 0 },
  subscriberGain: { type: Number, default: 0 },
  likes: { type: Number, default: 0 },
  watchTimeMinutes: { type: Number, default: 0 },
  publishedAt: { type: Date, default: Date.now }
}, { timestamps: true });

VideoLogSchema.index({ channelId: 1, publishedAt: -1 });
export default mongoose.model('VideoLog', VideoLogSchema);
