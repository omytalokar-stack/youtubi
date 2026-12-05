import mongoose from 'mongoose';

const InstagramAccountSchema = new mongoose.Schema({
  instagramAccountId: { type: String, required: true, unique: true, index: true },
  pageId: { type: String, default: '' },
  username: { type: String, required: true },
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
  lastScheduledDateIst: { type: String, default: '' },
  lastScheduledTimeIst: { type: String, default: '' },
  schedulerLeaseExpiresAt: { type: Date, default: null }
}, { timestamps: true });

export default mongoose.model('InstagramAccount', InstagramAccountSchema);
