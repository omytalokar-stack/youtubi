import mongoose from 'mongoose';

const ClipBridgeJobSchema = new mongoose.Schema({
  channel_id: { type: String, required: true, index: true },
  video_id: { type: String, required: true },
  video_title: { type: String, default: '' },
  video: {
    title: { type: String, default: '' },
    description: { type: String, default: '' },
    tags: { type: [String], default: [] },
    privacyStatus: { type: String, default: 'public' },
    thumbnailUrl: { type: String, default: '' },
    defaultLanguage: { type: String, default: '' },
    defaultAudioLanguage: { type: String, default: '' }
  },
  youtube_url: { type: String, required: true },
  duration_sec: { type: Number, enum: [15, 20, 30], required: true },
  start_sec: { type: Number, default: null },
  end_sec: { type: Number, default: null },
  hook_line: { type: String, default: '' },
  ig_caption: { type: String, default: '' },
  fb_caption: { type: String, default: '' },
  save_facebook_reels_package: { type: Boolean, default: false },
  target_instagram_account_id: { type: String, default: '' },
  target_instagram_handle: { type: String, default: '' },
  status: {
    type: String,
    enum: ['queued', 'downloading', 'analyzing', 'rendering', 'staged_to_omes', 'failed'],
    default: 'queued',
    index: true
  },
  omes_reel_id: { type: String, default: '' },
  preview_url: { type: String, default: '' },
  error: { type: String, default: '' },
  error_message: { type: String, default: '' },
  failed_stage: { type: String, enum: ['', 'downloading', 'analyzing', 'rendering', 'staging'], default: '' },
  source_deleted: { type: Boolean, default: false },
  cleaned_up_at: { type: Date, default: null },
  cooldown_until: { type: Date, required: true },
  cooldown_guard: { type: Boolean, default: true }
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }
});

ClipBridgeJobSchema.index(
  { channel_id: 1, video_id: 1, cooldown_guard: 1 },
  {
    unique: true,
    partialFilterExpression: { cooldown_guard: true },
    name: 'unique_clip_bridge_video_cooldown'
  }
);
ClipBridgeJobSchema.index({ channel_id: 1, created_at: -1 });

export default mongoose.model('ClipBridgeJob', ClipBridgeJobSchema);
