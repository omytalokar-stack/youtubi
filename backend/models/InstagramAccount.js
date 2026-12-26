import mongoose from 'mongoose';

const InstagramAccountSchema = new mongoose.Schema({
  instagramAccountId: { type: String, required: true, unique: true, index: true },
  pageId: { type: String, default: '' },
  username: { type: String, required: true },
  displayName: { type: String, default: '' },
  linkedChannelId: { type: String, trim: true, default: undefined },
  accessToken: {
    ciphertext: { type: String, required: true },
    iv: { type: String, required: true },
    authTag: { type: String, required: true }
  },
  niche: { type: String, default: '' },
  language: { type: String, enum: ['Hindi', 'Hinglish', 'Marathi', 'English'], default: 'Hindi' },
  toneAndStyle: { type: String, default: '' },
  fixedFooter: { type: String, default: '' },
  coreHashtags: { type: [String], default: [] },
  scheduleTimesIst: {
    type: [{ type: String, match: /^(?:[01]\d|2[0-3]):[0-5]\d$/ }],
    default: []
  },
  enabled: { type: Boolean, default: false },
  autoPostEnabled: { type: Boolean, default: false },
  publishTimeIst: { type: String, default: '16:00', match: /^(?:[01]\d|2[0-3]):[0-5]\d$/ },
  lastAutoPostDate: {
    type: String,
    default: '',
    validate: {
      validator: (value) => value === '' || /^\d{4}-\d{2}-\d{2}$/.test(value),
      message: 'lastAutoPostDate must use YYYY-MM-DD format.'
    }
  },
  lastPostStatus: {
    type: String,
    enum: ['idle', 'queued', 'published', 'failed'],
    default: 'idle'
  },
  lastPostError: { type: String, default: '' },
  isActive: { type: Boolean, default: false },
  lastScheduledDateIst: { type: String, default: '' },
  lastScheduledTimeIst: { type: String, default: '' },
  schedulerLeaseExpiresAt: { type: Date, default: null },
  schedulerLeaseToken: { type: String, default: '' }
}, { timestamps: true });

InstagramAccountSchema.index(
  { linkedChannelId: 1 },
  {
    unique: true,
    partialFilterExpression: { linkedChannelId: { $type: 'string' } },
    name: 'unique_instagram_linked_channel'
  }
);
InstagramAccountSchema.index(
  { isActive: 1 },
  {
    unique: true,
    partialFilterExpression: { isActive: true },
    name: 'unique_active_instagram_account'
  }
);

export default mongoose.model('InstagramAccount', InstagramAccountSchema);
