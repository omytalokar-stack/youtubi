import mongoose from 'mongoose';

const AudienceProfileSchema = new mongoose.Schema({
  ageGroup: { type: String, default: '' },
  genderSplit: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  primaryRegion: { type: String, default: '' },
  primaryLanguage: { type: String, default: '' },
  viewerMix: {
    newShare: { type: Number, default: 0 },
    casualShare: { type: Number, default: 0 },
    regularShare: { type: Number, default: 0 }
  },
  lifeStageInterests: { type: [String], default: [] },
  peakActiveWindowIst: { type: String, default: '' },
  externalAudienceThemes: { type: [String], default: [] },
  crossFormatReadiness: { type: String, default: 'unknown' }
}, { _id: false });

const LockedWinningFormulaSchema = new mongoose.Schema({
  hookStyle: { type: String, default: '' },
  themeBucket: { type: String, default: '' },
  pacing: { type: String, default: '' },
  optimalLengthSeconds: { type: Number, default: 0 },
  metadataStructure: { type: String, default: '' },
  topSearchTerms: { type: [String], default: [] },
  seriesPattern: { type: String, default: '' },
  signOff: { type: String, default: '' },
  levelUnlocked: { type: Number, default: 0 }
}, { _id: false });

const TestedVideoSchema = new mongoose.Schema({
  videoId: { type: String, default: '' },
  testedAt: { type: Date, default: null },
  views: { type: Number, default: 0 },
  uniqueViewers: { type: Number, default: 0 },
  averageViewDuration: { type: Number, default: 0 },
  averagePercentageViewed: { type: Number, default: 0 },
  choseToViewPct: { type: Number, default: 0 },
  ctr: { type: Number, default: 0 },
  likes: { type: Number, default: 0 },
  subscriberGain: { type: Number, default: 0 },
  targetAudienceRetention: { type: Number, default: 0 }
}, { _id: false });

const ActiveExperimentSchema = new mongoose.Schema({
  id: { type: String, default: '' },
  format: { type: String, enum: ['shorts', 'longForm'], default: 'shorts' },
  contentBucket: { type: String, default: '' },
  levelTarget: { type: Number, default: 1 },
  hypothesis: { type: String, default: '' },
  variableChanged: { type: String, enum: ['hookStyle', 'titlePattern', 'topicBucket', 'pacingLoop'], default: 'topicBucket' },
  diagnosisTrigger: { type: String, default: '' },
  startedAt: { type: Date, default: null },
  evaluationWindowDays: { type: Number, min: 3, max: 4, default: 4 },
  minVideosToEvaluate: { type: Number, min: 3, default: 3 },
  evaluationStatus: { type: String, default: 'Collecting evaluation-window uploads.' },
  baselinePeakViews: { type: Number, default: 0 },
  baselineRollingMedianViews: { type: Number, default: 0 },
  baselineUniqueViewers: { type: Number, default: 0 },
  baselineAvdSeconds: { type: Number, default: 0 },
  baselineApvPct: { type: Number, default: 0 },
  baselineChoseToViewOrCtrPct: { type: Number, default: 0 },
  baselineSubscriberGain: { type: Number, default: 0 },
  baselineLikeRate: { type: Number, default: 0 },
  videosTested: { type: [TestedVideoSchema], default: [] }
}, { _id: false, minimize: false });

const BlacklistedExperimentSchema = new mongoose.Schema({
  hypothesis: { type: String, default: '' },
  variableChanged: { type: String, default: '' },
  antiPattern: { type: String, default: '' },
  reason: { type: String, default: '' },
  blacklistedAt: { type: Date, default: Date.now }
}, { _id: false });

const PlateauStateSchema = new mongoose.Schema({
  consecutiveStalls: { type: Number, default: 0 },
  lastStableAt: { type: Date, default: null },
  holdUntil: { type: Date, default: null },
  plateauDetectedAt: { type: Date, default: null },
  lastEvaluatedVideoId: { type: String, default: '' }
}, { _id: false });

const FormatStateSchema = new mongoose.Schema({
  experimentLevel: { type: Number, min: 0, default: 0 },
  audienceProfile: { type: AudienceProfileSchema, default: () => ({}) },
  lockedWinningFormula: { type: LockedWinningFormulaSchema, default: () => ({}) },
  activeExperiment: { type: ActiveExperimentSchema, default: null },
  blacklistedExperiments: { type: [BlacklistedExperimentSchema], default: [] },
  plateauState: { type: PlateauStateSchema, default: () => ({}) }
}, { _id: false, minimize: false });

const BrainMemorySchema = new mongoose.Schema({
  channelId: { type: String, required: true, unique: true, index: true },
  selfCorrectionEnabled: { type: Boolean, default: true },
  winningTactics: { type: [String], default: [] },
  mistakeRules: { type: [String], default: [] },
  winningBlueprint: { type: String, default: '' },
  nextVideoStrategy: { type: String, default: '' },
  performanceScorecard: [{
    videoId: { type: String, default: '' },
    title: { type: String, default: '' },
    classification: { type: String, enum: ['winner', 'underperformer'], default: 'underperformer' },
    score: { type: Number, default: 0 },
    views: { type: Number, default: 0 },
    format: { type: String, enum: ['shorts', 'longForm'], default: 'shorts' },
    impressions: { type: Number, default: 0 },
    ctr: { type: Number, default: 0 },
    averageViewDuration: { type: Number, default: 0 },
    retention: { type: Number, default: 0 },
    uniqueViewers: { type: Number, default: 0 },
    choseToViewPct: { type: Number, default: 0 },
    subscriberGain: { type: Number, default: 0 },
    likes: { type: Number, default: 0 },
    publishedAt: { type: Date, default: null }
  }],
  formatStates: {
    shorts: { type: FormatStateSchema, default: () => ({}) },
    longForm: { type: FormatStateSchema, default: () => ({}) }
  },
  lastAutoAuditAt: { type: Date, default: null }
}, { timestamps: true });

export default mongoose.model('BrainMemory', BrainMemorySchema);
