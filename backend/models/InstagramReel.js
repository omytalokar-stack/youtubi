import mongoose from 'mongoose';

const InstagramReelSchema = new mongoose.Schema({
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'InstagramAccount', required: true, index: true },
  videoPath: { type: String, default: '' },
  videoStorageId: { type: mongoose.Schema.Types.ObjectId, default: null },
  sourceStorageId: { type: mongoose.Schema.Types.ObjectId, default: null },
  videoUrl: { type: String, required: true },
  sourceUrl: { type: String, default: '' },
  filename: { type: String, required: true },
  videoMetadata: {
    fileSizeBytes: { type: Number, default: null },
    sourceType: { type: String, enum: ['upload', 'remote-url'], default: 'upload' }
  },
  status: {
    type: String,
    enum: ['processing', 'preparing', 'staged', 'optimizing', 'publishing', 'published', 'failed'],
    default: 'staged',
    index: true
  },
  algorithmPackage: {
    hook: { type: String, default: '' },
    caption: { type: String, default: '' },
    hashtags: { type: [String], default: [] },
    altText: { type: String, default: '' },
    firstComment: { type: String, default: '' },
    bestPostingWindow: { type: String, default: '' }
  },
  publishedUrl: { type: String, default: '' },
  publishedAt: { type: Date, default: null },
  error: { type: String, default: '' },
  processingStartedAt: { type: Date, default: null }
}, { timestamps: true });

InstagramReelSchema.index({ accountId: 1, createdAt: -1 });

export default mongoose.model('InstagramReel', InstagramReelSchema);
