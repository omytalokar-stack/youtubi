export type Channel = { channelId: string; channelTitle: string; thumbnailUrl: string };
export type Profile = {
  channelId: string;
  channelTitle: string;
  niche: string;
  language: 'Hindi' | 'Hinglish' | 'Marathi' | 'English';
  toneAndStyle: string;
  visualKeywordsPrefix: string;
  metadataBlueprint: { titleSuffix: string; fixedDescriptionFooter: string; coreTags: string[] };
  autoPublishEnabled: boolean;
  publishTimeIst: string;
  lastAutoPublishedDateIst: string;
  automation: {
    enabled: boolean;
    scheduleHourIST: number;
    scheduleMinuteIST: number;
    privacyStatus: 'private' | 'unlisted' | 'public';
    lastPublishedDateIST: string;
    omes?: {
      enabled: boolean;
      frequency: 'daily' | 'alternate';
      publishTimeIst: string;
      lastOmesRunAt: string | null;
      lastOptimizedVideoId: string | null;
    };
  };
};
export type OmesVideoHistory = {
  videoId: string;
  title: string;
  description: string;
  tags: string[];
  categoryId: string;
  publishedAt: string;
  privacyStatus: 'private' | 'unlisted' | 'public';
  views: number;
  likes: number;
};
export type OmesAuditLog = {
  videoId: string;
  beforeTitle: string;
  afterTitle: string;
  beforeTagCount: number;
  afterTagCount: number;
  privacyBefore: string;
  privacyAfter: string;
  optimizedAt: string;
};
export type Brain = {
  channelId: string;
  selfCorrectionEnabled: boolean;
  winningTactics: string[];
  mistakeRules: string[];
  winningBlueprint: string;
  nextVideoStrategy: string;
  performanceScorecard: {
    videoId: string;
    title: string;
    format?: 'shorts' | 'longForm';
    classification: 'winner' | 'underperformer';
    score: number;
    views: number;
    impressions: number;
    ctr: number;
    averageViewDuration: number;
    retention: number;
    uniqueViewers?: number;
    subscriberGain?: number;
    likes: number;
    publishedAt: string | null;
  }[];
  formatStates?: Partial<Record<'shorts' | 'longForm', FormatBrainState>>;
  lastAutoAuditAt: string | null;
};
export type FormatBrainState = {
  experimentLevel: number;
  audienceProfile?: {
    ageGroup?: string;
    genderSplit?: Record<string, number>;
    primaryRegion?: string;
    primaryLanguage?: string;
    viewerMix?: { newShare?: number; casualShare?: number; regularShare?: number };
    lifeStageInterests?: string[];
    peakActiveWindowIst?: string;
    externalAudienceThemes?: string[];
    crossFormatReadiness?: string;
  };
  lockedWinningFormula?: {
    hookStyle?: string;
    themeBucket?: string;
    pacing?: string;
    optimalLengthSeconds?: number;
    metadataStructure?: string;
    topSearchTerms?: string[];
    seriesPattern?: string;
    signOff?: string;
    levelUnlocked?: number;
  };
  activeExperiment?: {
    id: string;
    format: 'shorts' | 'longForm';
    contentBucket: string;
    levelTarget: number;
    hypothesis: string;
    variableChanged: 'hookStyle' | 'titlePattern' | 'topicBucket' | 'pacingLoop';
    diagnosisTrigger: string;
    startedAt: string | null;
    evaluationWindowDays: number;
    minVideosToEvaluate: number;
    evaluationStatus?: string;
    videosTested: { videoId: string }[];
  } | null;
  blacklistedExperiments?: {
    hypothesis: string;
    variableChanged: string;
    antiPattern: string;
    reason: string;
    blacklistedAt: string;
  }[];
  plateauState?: { consecutiveStalls: number; holdUntil: string | null };
};
export type Video = {
  videoId: string;
  title: string;
  publishedAt: string;
  views: number;
  likes: number;
  watchTimeMinutes: number;
  impressions?: number;
  ctr?: number;
  averageViewDuration?: number;
  retention?: number;
};
export type Stats = {
  channel: Channel;
  kpis: { views: number; subscribers: number; watchTimeMinutes: number; videos: number };
  recentVideos: Video[];
};
export type PipelineStage = 'idle' | 'queued' | 'optimizing' | 'dna' | 'writing' | 'rendering' | 'uploading' | 'completed' | 'failed';
export type PipelineStatus = {
  channelId: string;
  stage: PipelineStage;
  lastVideoTitle: string;
  timestamp: string;
  reason?: string;
  runStatus?: 'idle' | 'queued' | 'running' | 'completed' | 'skipped' | 'failed';
  runSource?: 'scheduled' | 'manual' | '';
  runMode?: 'auto-upload' | 'omes' | '';
  failedAtStage?: Exclude<PipelineStage, 'idle' | 'completed' | 'failed'>;
};
export type ChannelHealthStatus = 'healthy' | 'warning' | 'error' | 'expired';
export type ChannelHealth = {
  id: string;
  platform: 'youtube' | 'instagram';
  name: string;
  status: ChannelHealthStatus;
  publishStatus: string;
  slotStatus: 'published' | 'queued' | 'retrying' | 'missed' | 'upcoming' | 'disabled';
  lastUploadAt: string | null;
  nextScheduledAt: string | null;
  message: string;
  timestamp: string | null;
  retryCount: number;
  alertId: string | null;
};
export type HealthError = {
  id: string | null;
  channelId: string;
  channelName: string;
  platform: 'youtube' | 'instagram';
  status: ChannelHealthStatus;
  message: string;
  timestamp: string | null;
  retryCount: number;
};
export type NotificationSummary = {
  generatedAt: string;
  overallSummary: [string, string];
  alertCount: number;
  channels: ChannelHealth[];
  recentErrors: HealthError[];
};
export type CompetitorConfig = {
  channel_id: string;
  niche: string;
  seed_keywords: string[];
  competitor_channel_ids: string[];
  manual_competitor_channel_ids: string[];
  competitor_sources: {
    channel_id: string;
    auto_discovered: boolean;
    last_discovery_at: string | null;
    source: 'auto' | 'manual';
    channel_title?: string;
    average_views?: number;
    recent_video_count?: number;
    views_per_hour?: number;
    last_video_published_at?: string | null;
  }[];
  auto_discover_competitors: boolean;
  last_discovery_at: string | null;
  last_discovery_attempt_at?: string | null;
  cooldown_days: number;
  auto_apply_seo: boolean;
  auto_apply_metadata: boolean;
  last_metadata_change_at: string | null;
  last_successful_scan_date_ist?: string;
  last_scan_attempt_at?: string | null;
  analysis_status: 'idle' | 'running' | 'completed' | 'failed';
  seo_rules?: {
    suggested_topics: string[];
    script_hook_tweaks: string[];
    title_patterns: string[];
    tags: string[];
    applied_at: string;
  }[];
};
export type CompetitorCooldown = {
  cooldown_days: number;
  last_metadata_change_at: string | null;
  eligible_at: string | null;
  eligible_to_apply: boolean;
  days_remaining: number;
};
export type CompetitorBreakdown = {
  why_it_went_viral: string;
  opening_hook_pattern: string;
  title_formula: string;
  thumbnail_style: string;
  emotional_trigger: string;
  cultural_or_collaboration_angle: string;
  comment_sentiment: string;
};
export type CompetitorOutlier = {
  video_id: string;
  competitor_channel_id: string;
  competitor_title: string;
  title: string;
  tags: string[];
  thumbnail_url: string;
  published_at_ist: string;
  duration_seconds: number;
  views: number;
  likes: number;
  comments: number;
  baseline_average_views: number;
  baseline_multiplier: number;
  views_per_hour: number;
  breakdown: CompetitorBreakdown | null;
};
export type CompetitorReport = {
  fetched_at: string;
  viral_outliers: CompetitorOutlier[];
  winning_patterns: {
    title_formulas: string[];
    opening_hook_patterns: string[];
    thumbnail_styles: string[];
    best_publish_window_ist: string;
  };
  adaptations: {
    suggested_topics: string[];
    script_hook_tweaks: string[];
    seo_rule_updates: {
      title_patterns: string[];
      cumulative_tags: string[];
      optional_publish_time_adjustment: string;
    };
    proposed_channel_metadata_change: {
      description_suggestion: string;
      settings_suggestion: string;
      metadata_change: { coreTags: string[] } | null;
      eligible_to_apply: boolean;
    };
  };
  cooldown: CompetitorCooldown;
  analysis_note: string;
  automation?: {
    auto_apply_seo: boolean;
    seo_status: string;
    auto_apply_metadata: boolean;
    metadata_status: string;
    metadata_cooldown: CompetitorCooldown;
    error?: string;
  };
};
