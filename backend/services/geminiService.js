import ChannelProfile from '../models/ChannelProfile.js';
import BrainMemory from '../models/BrainMemory.js';
import VideoLog from '../models/VideoLog.js';
import { learnChannelPerformance } from './analyticsOptimizer.js';
import { createGeminiClient, GEMINI_TEXT_MODELS, withGeminiModels } from './geminiApiKeys.js';
import { buildFallbackVectorCode, validateCanvasAnimationCode } from './visualService.js';

function parseJson(text) {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JSON.parse(cleaned);
}

function scriptWordCount(script) {
  return script.trim().split(/\s+/).filter(Boolean).length;
}

function normalizedWords(text) {
  return String(text).toLocaleLowerCase().replace(/[\p{P}\p{S}]/gu, ' ').trim().split(/\s+/).filter(Boolean);
}

const SCENE_COUNT = 5;
const STORYBOARD_ACT_COUNT = 4;
export const STORYBOARD_MAX_DURATION_SECONDS = 24;
const MAX_DRAFT_CORRECTIONS = 5;
const TOPIC_STOP_WORDS = new Set([
  'about', 'after', 'again', 'also', 'been', 'before', 'being', 'could', 'from', 'have',
  'into', 'just', 'more', 'most', 'other', 'over', 'same', 'some', 'than', 'that',
  'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'very',
  'what', 'when', 'where', 'which', 'while', 'with', 'would', 'your', 'aaj', 'aur',
  'hai', 'hain', 'hum', 'kar', 'kya', 'mein', 'ki', 'ka', 'ke', 'ko', 'par', 'se',
  'yeh', 'woh', 'जो', 'और', 'यह', 'वह', 'क्या', 'है', 'हैं', 'का', 'की', 'के', 'में'
]);

function splitSentences(text) {
  return String(text || '').match(/[^.!?।]+[.!?।]?/gu)?.map((sentence) => sentence.trim()).filter(Boolean) || [];
}

function titlePrefixEnd(text, title) {
  const titleWords = normalizedWords(title);
  const textWords = [...String(text || '').matchAll(/[\p{L}\p{N}]+/gu)];
  if (!titleWords.length || textWords.length < titleWords.length) return null;
  const matches = textWords.slice(0, titleWords.length);
  if (matches.some((match, index) => match[0].toLocaleLowerCase() !== titleWords[index])) return null;
  const lastMatch = matches.at(-1);
  return lastMatch.index + lastMatch[0].length;
}

function stripTitlePrefix(text, title) {
  const end = titlePrefixEnd(text, title);
  if (end === null) return null;
  const remaining = String(text).slice(end).replace(/^[\p{P}\p{S}\s]+/u, '').trim();
  if (!normalizedWords(remaining).length) return '';
  const firstCharacter = Array.from(remaining)[0];
  return firstCharacter.toLocaleUpperCase() + remaining.slice(firstCharacter.length);
}

function hasTitleEchoAtOpening(title, script) {
  const titleWords = normalizedWords(title);
  const openingWords = [...String(splitSentences(script)[0] || '').matchAll(/[\p{L}\p{N}]+/gu)];
  return titleWords.length > 0 && openingWords.some((_, index) =>
    titleWords.every((word, offset) =>
      openingWords[index + offset]?.[0].toLocaleLowerCase() === word
    )
  );
}

function removeTitleEchoFromDraft(result) {
  if (!result || typeof result !== 'object' || typeof result.script !== 'string') return result;
  const sentences = splitSentences(result.script);
  if (!sentences.length || titlePrefixEnd(sentences[0], result.title) === null) return result;

  const opening = stripTitlePrefix(sentences[0], result.title);
  if (opening) sentences[0] = opening;
  else sentences.shift();
  result.script = sentences.join(' ');

  if (Array.isArray(result.subtitleBeats) &&
      titlePrefixEnd(result.subtitleBeats[0], result.title) !== null) {
    const beat = stripTitlePrefix(result.subtitleBeats[0], result.title);
    if (beat) result.subtitleBeats[0] = beat;
    else result.subtitleBeats.shift();
  }
  if (Array.isArray(result.scenes) && result.scenes[0] &&
      titlePrefixEnd(result.scenes[0].sentence, result.title) !== null) {
    const sentence = stripTitlePrefix(result.scenes[0].sentence, result.title);
    if (sentence) result.scenes[0].sentence = sentence;
    else result.scenes.shift();
  }
  return result;
}

function topicTokens(text) {
  return normalizedWords(text).filter((word) => word.length > 2 && !TOPIC_STOP_WORDS.has(word));
}

function isNearDuplicate(left, right) {
  const leftTokens = topicTokens(left);
  const rightTokens = topicTokens(right);
  const leftSet = new Set(leftTokens);
  const rightSet = new Set(rightTokens);
  const smallerSize = Math.min(leftSet.size, rightSet.size);
  if (smallerSize < 3) return false;
  const intersection = [...leftSet].filter((word) => rightSet.has(word)).length;
  const unionSize = new Set([...leftSet, ...rightSet]).size;
  return intersection / smallerSize >= 0.72 || intersection / unionSize >= 0.58;
}

export function findSimilarRecentTopic(result, recentVideos = []) {
  const current = [result.topic, result.title, result.hook, splitSentences(result.script)[0], result.script]
    .filter((value) => typeof value === 'string' && value.trim());
  for (const video of recentVideos) {
    const previous = [video.topic, video.title, video.hook, splitSentences(video.script)[0], video.script]
      .filter((value) => typeof value === 'string' && value.trim());
    if (current.some((candidate) => previous.some((item) => isNearDuplicate(candidate, item)))) {
      return video.title || video.topic || video.hook || 'a recent video';
    }
  }
  return '';
}

export function buildRecentTopicPrompt(recentVideos = []) {
  const recentTitles = recentVideos.map((video) => video.title || '').filter(Boolean);
  const recentTopics = recentVideos.map((video) => ({
    title: video.title || '',
    topic: video.topic || splitSentences(video.script)[0] || video.hook || video.title || '',
    hook: video.hook || ''
  }));
  return `Recent video titles to avoid: ${JSON.stringify(recentTitles)}. Choose a completely distinct angle or subtopic, not just different wording. Do not reuse the same central fact, story, person, event, or takeaway. Compare against these recent topics and hooks: ${JSON.stringify(recentTopics)}.`;
}

function normalizedVisualQuery(query) {
  return String(query || '').toLocaleLowerCase().replace(/[\p{P}\p{S}]/gu, ' ').trim().replace(/\s+/g, ' ');
}

function includesPrefix(query, prefix) {
  const normalizedQuery = normalizedVisualQuery(query);
  const normalizedPrefix = normalizedVisualQuery(prefix);
  return !normalizedPrefix || normalizedQuery.includes(normalizedPrefix);
}

export function validateCreativeDraft(result, recentVideos = [], visualPrefix = '', options = {}) {
  if (!Array.isArray(recentVideos)) {
    options = recentVideos || {};
    recentVideos = [];
    visualPrefix = '';
  }
  const allowSentenceWordCountVariance = options.allowSentenceWordCountVariance === true;
  if (!result || typeof result !== 'object') return 'the response must be a JSON object';
  const words = typeof result.script === 'string' ? scriptWordCount(result.script) : 0;
  if (words < 55 || words > 70) return `the script has ${words} words instead of 55-70`;
  if (!String(result.hook || '').trim() || !String(result.title || '').trim() || !String(result.topic || '').trim()) {
    return 'hook, title, and a concise topic are required';
  }
  const cleanHook = String(result.hook).trim().replace(/\s+/g, ' ');
  if (scriptWordCount(cleanHook) < 2 || scriptWordCount(cleanHook) > 4 ||
      Array.from(cleanHook).length > 24) {
    return 'the visual hook must contain 2-4 words and at most 24 characters';
  }
  const sentences = splitSentences(result.script);
  if (sentences.length !== SCENE_COUNT) return `the script has ${sentences.length} sentences instead of ${SCENE_COUNT}`;
  if (hasTitleEchoAtOpening(result.title, result.script)) {
    return 'the opening spoken sentence repeats the title';
  }
  if (!allowSentenceWordCountVariance &&
      sentences.some((sentence) => scriptWordCount(sentence) < 11 || scriptWordCount(sentence) > 14)) {
    return 'every spoken sentence must contain 11-14 words';
  }
  const weakOpeners = /^(?:hello\s+guys\b|kya\s+aap\s+jaante\s+hain\b|क्या\s+आप\s+जानते\s+हैं\b|doston\b.{0,80}\b(?:baat\s+kar(?:enge|te\s+hain)|talk\s+about)\b)/iu;
  if (weakOpeners.test(sentences[0]) || weakOpeners.test(String(result.hook))) {
    return 'the hook uses a forbidden weak introduction';
  }
  if (normalizedWords(result.loopEnding || '').join(' ') !== normalizedWords(sentences.at(-1)).join(' ')) {
    return 'loopEnding must exactly match the final spoken sentence';
  }
  if (!Array.isArray(result.subtitleBeats) || result.subtitleBeats.length !== SCENE_COUNT ||
      result.subtitleBeats.some((beat) => typeof beat !== 'string' ||
        (!allowSentenceWordCountVariance && (scriptWordCount(beat) < 11 || scriptWordCount(beat) > 14))) ||
      normalizedWords(result.subtitleBeats.join(' ')).join(' ') !== normalizedWords(result.script).join(' ')) {
    return allowSentenceWordCountVariance
      ? 'subtitleBeats must contain five scene beats that reproduce the script exactly'
      : 'subtitleBeats must contain five 11-14 word scene beats that reproduce the script exactly';
  }
  if (!Array.isArray(result.scenes) || result.scenes.length !== SCENE_COUNT) {
    return `the draft must contain exactly ${SCENE_COUNT} scenes`;
  }
  const visualQueries = [];
  for (let index = 0; index < SCENE_COUNT; index += 1) {
    const scene = result.scenes[index];
    if (!scene || typeof scene.sentence !== 'string' || typeof scene.visualQuery !== 'string' ||
        !scene.sentence.trim() || !scene.visualQuery.trim() ||
        ['action', 'motion', 'camera', 'lighting'].some((field) => typeof scene[field] !== 'string' || !scene[field].trim())) {
      return `scene ${index + 1} needs a sentence, visualQuery, action, motion, camera, and lighting`;
    }
    if (normalizedWords(scene.sentence).join(' ') !== normalizedWords(result.subtitleBeats[index]).join(' ')) {
      return `scene ${index + 1} must align with its spoken subtitle beat`;
    }
    if (!includesPrefix(scene.visualQuery, visualPrefix)) {
      return `scene ${index + 1} visualQuery must include the channel visual search prefix`;
    }
    visualQueries.push(normalizedVisualQuery(scene.visualQuery));
  }
  if (new Set(visualQueries).size !== SCENE_COUNT) return 'all five visualQuery values must be distinct';
  const repeatedTopic = findSimilarRecentTopic(result, recentVideos);
  if (repeatedTopic) return `the topic is too similar to a recent video: "${repeatedTopic}"`;
  return null;
}

function splitIntoScenes(script) {
  const sentences = splitSentences(script);
  if (sentences.length === SCENE_COUNT) return sentences;
  const words = script.trim().split(/\s+/).filter(Boolean);
  const baseSize = Math.floor(words.length / SCENE_COUNT);
  const extraWords = words.length % SCENE_COUNT;
  const beats = [];
  let offset = 0;
  for (let index = 0; index < SCENE_COUNT; index += 1) {
    const size = baseSize + (index < extraWords ? 1 : 0);
    beats.push(words.slice(offset, offset + size).join(' '));
    offset += size;
  }
  return beats;
}

export function normalizeSubtitleBeats(script, subtitleBeats) {
  if (Array.isArray(subtitleBeats) &&
      subtitleBeats.length === SCENE_COUNT &&
      subtitleBeats.every((beat) => typeof beat === 'string' && scriptWordCount(beat) >= 11 && scriptWordCount(beat) <= 14) &&
      normalizedWords(subtitleBeats.join(' ')).join(' ') === normalizedWords(script).join(' ')) {
    return subtitleBeats;
  }
  return splitIntoScenes(script);
}

const cameraMoves = [
  'slow push-in toward the subject',
  'gentle pan from left to right',
  'low-angle tracking move',
  'slow orbit around the subject',
  'steady pull-back revealing the full scene'
];

const motionCues = [
  'the subject moves naturally into the scene',
  'a small environmental detail shifts in the foreground',
  'the subject turns toward the focal point',
  'light and nearby objects move gently',
  'the subject settles into the final composition'
];

const lightingCues = [
  'soft directional light with natural shadows',
  'warm side light with gentle contrast',
  'diffused daylight and balanced colors',
  'subtle backlight with a clear focal point',
  'natural golden-hour light with soft shadows'
];

function sourceScenePrompts(result) {
  const raw = Array.isArray(result.scenePrompts) ? result.scenePrompts
    : Array.isArray(result.sceneQueries) ? result.sceneQueries
      : Array.isArray(result.scenes) ? result.scenes
        : typeof result.scenePrompts === 'string' ? result.scenePrompts.split(/\r?\n/)
          : [];
  return raw.filter((prompt) => typeof prompt === 'string' && prompt.trim()).map((prompt) =>
    prompt.trim().replace(/^\s*(?:scene\s*)?\d+[.): -]\s*/i, '')
  );
}

export function normalizeScenePrompts(result, profile = {}) {
  if (Array.isArray(result.scenes) && result.scenes.length === SCENE_COUNT &&
      result.scenes.every((scene) => scene && typeof scene === 'object')) {
    return result.scenes.map((scene, index) => {
      const sentence = scene.sentence || splitIntoScenes(result.script)[index];
      return `ACTION: ${scene.action || sentence}; MOTION: ${scene.motion || motionCues[index]}; CAMERA: ${scene.camera || cameraMoves[index]}; LIGHTING: ${scene.lighting || lightingCues[index]}; STYLE: cinematic 3D or 2D animation with expressive character motion.`;
    });
  }
  const prompts = sourceScenePrompts(result);
  if (prompts.length === SCENE_COUNT && prompts.every((prompt) =>
    ['action:', 'motion:', 'camera:', 'lighting:'].every((label) => prompt.toLowerCase().includes(label))
  )) {
    return prompts.map((prompt) => `${prompt} STYLE: cinematic 3D or 2D animation with glowing particles and expressive character motion.`);
  }
  const scriptBeats = splitIntoScenes(result.script);
  const context = [profile.channelTitle, profile.niche, profile.visualKeywordsPrefix].filter(Boolean).join(', ');
  return Array.from({ length: SCENE_COUNT }, (_, index) => {
    const source = prompts.length
      ? prompts[Math.min(prompts.length - 1, Math.floor(index * prompts.length / SCENE_COUNT))]
      : scriptBeats[index];
    const action = [source, `story moment: ${scriptBeats[index]}`, context].filter(Boolean).join('; ')
      .replace(/\b(?:action|motion|camera|lighting):/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    return `ACTION: ${action}; MOTION: ${motionCues[index]} with glowing particles trailing the movement; CAMERA: ${cameraMoves[index]}; LIGHTING: ${lightingCues[index]}; STYLE: cinematic 3D or 2D animation.`;
  });
}

export function normalizeVisualQueries(result, profile = {}) {
  const prefix = String(profile.visualKeywordsPrefix || '').trim();
  const scenes = Array.isArray(result.scenes) ? result.scenes : [];
  return Array.from({ length: SCENE_COUNT }, (_, index) => {
    const sentence = scenes[index]?.sentence || splitIntoScenes(result.script)[index];
    const visualQuery = String(scenes[index]?.visualQuery || sentence).trim();
    return prefix && !includesPrefix(visualQuery, prefix) ? `${prefix}, ${visualQuery}` : visualQuery;
  });
}

export function buildWordBeatTimestamps(script, durationSeconds) {
  if (typeof script !== 'string' || !script.trim()) throw new TypeError('A non-empty script is required.');
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 ||
      durationSeconds > STORYBOARD_MAX_DURATION_SECONDS) {
    throw new RangeError(`Narration duration must be within 0..${STORYBOARD_MAX_DURATION_SECONDS} seconds.`);
  }
  const words = script.trim().split(/\s+/);
  return words.map((word, index) => ({
    word,
    index,
    start: index * durationSeconds / words.length,
    end: index + 1 === words.length ? durationSeconds : (index + 1) * durationSeconds / words.length
  }));
}

export function buildSubtitleBeatTimestamps(subtitleBeats, durationSeconds) {
  if (!Array.isArray(subtitleBeats) || subtitleBeats.length !== SCENE_COUNT ||
      subtitleBeats.some((beat) => typeof beat !== 'string' || !beat.trim())) {
    throw new TypeError(`Exactly ${SCENE_COUNT} non-empty subtitle beats are required.`);
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 ||
      durationSeconds > STORYBOARD_MAX_DURATION_SECONDS) {
    throw new RangeError(`Narration duration must be within 0..${STORYBOARD_MAX_DURATION_SECONDS} seconds.`);
  }
  const totalWords = subtitleBeats.reduce((total, beat) => total + beat.trim().split(/\s+/).length, 0);
  let wordOffset = 0;
  return subtitleBeats.map((spokenWords, beatIndex) => {
    const wordCount = spokenWords.trim().split(/\s+/).length;
    const startWord = wordOffset;
    wordOffset += wordCount;
    return {
      beatIndex,
      spokenWords,
      startTime: startWord * durationSeconds / totalWords,
      endTime: wordOffset === totalWords ? durationSeconds : wordOffset * durationSeconds / totalWords
    };
  });
}

export function buildNarrationSegments(script, subtitleBeats, durationSeconds) {
  if (typeof script !== 'string' || !script.trim()) throw new TypeError('A non-empty script is required.');
  if (!Array.isArray(subtitleBeats) || subtitleBeats.length !== SCENE_COUNT ||
      subtitleBeats.some((beat) => typeof beat !== 'string' || !beat.trim())) {
    throw new TypeError(`Exactly ${SCENE_COUNT} non-empty subtitle beats are required.`);
  }
  if (normalizedWords(script).join(' ') !== normalizedWords(subtitleBeats.join(' ')).join(' ')) {
    throw new TypeError('Subtitle beats must reproduce the spoken script exactly and in order.');
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 ||
      durationSeconds > STORYBOARD_MAX_DURATION_SECONDS) {
    throw new RangeError(`Narration duration must be within 0..${STORYBOARD_MAX_DURATION_SECONDS} seconds.`);
  }
  const words = script.trim().split(/\s+/);
  const baseWordCount = Math.floor(words.length / STORYBOARD_ACT_COUNT);
  const extraWords = words.length % STORYBOARD_ACT_COUNT;
  let wordOffset = 0;
  return Array.from({ length: STORYBOARD_ACT_COUNT }, (_, actIndex) => {
    const wordCount = baseWordCount + (actIndex < extraWords ? 1 : 0);
    const startWord = wordOffset;
    wordOffset += wordCount;
    return {
      actIndex,
      startTime: startWord * durationSeconds / words.length,
      endTime: wordOffset === words.length ? durationSeconds : wordOffset * durationSeconds / words.length,
      spokenSegment: words.slice(startWord, wordOffset).join(' ')
    };
  });
}

const ATTENTION_HOOKS = new Set([
  'pattern_interrupt_zoom', 'contrast_split', 'spotlight_reveal', 'payoff_loop'
]);
const CAMERA_MOTIONS = new Set([
  'slow_push_in', 'pan_left_to_right', 'tilt_up_reveal', 'dramatic_pull_back'
]);

function fallbackStoryboard(narrationSegments) {
  const hooks = [...ATTENTION_HOOKS];
  const cameraMotions = [...CAMERA_MOTIONS];
  const accents = ['#42D9FF', '#FFC857', '#FF617C', '#9B8CFF'];
  return narrationSegments.map((segment, index) => ({
    ...segment,
    attentionHook: hooks[index],
    visualAction: `Illustrate these exact spoken words with specific characters and props: ${segment.spokenSegment}`,
    cameraMotion: cameraMotions[index],
    palette: ['#071019', accents[index], '#F6F7F9']
  }));
}

function validateStoryboardResponse(result, narrationSegments) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.acts) ||
      result.acts.length !== STORYBOARD_ACT_COUNT) {
    throw new TypeError(`Storyboard must contain exactly ${STORYBOARD_ACT_COUNT} chronological acts.`);
  }
  const normalized = [];
  for (let index = 0; index < STORYBOARD_ACT_COUNT; index += 1) {
    const act = result.acts[index];
    const lockedSegment = narrationSegments[index];
    if (!act || typeof act !== 'object' || act.actIndex !== index ||
        typeof act.attentionHook !== 'string' || !ATTENTION_HOOKS.has(act.attentionHook) ||
        typeof act.visualAction !== 'string' || !act.visualAction.trim() ||
        typeof act.cameraMotion !== 'string' || !CAMERA_MOTIONS.has(act.cameraMotion) ||
        !Array.isArray(act.palette) || act.palette.length !== 3 ||
        act.palette.some((color) => typeof color !== 'string' || !/^#[\da-f]{6}$/i.test(color))) {
      throw new TypeError(`Storyboard act ${index + 1} has invalid direction or palette fields.`);
    }
    if (act.spokenSegment !== lockedSegment.spokenSegment ||
        act.startTime !== lockedSegment.startTime || act.endTime !== lockedSegment.endTime) {
      throw new TypeError(`Storyboard act ${index + 1} changed its locked speech or timestamps.`);
    }
    normalized.push({
      actIndex: index,
      spokenSegment: lockedSegment.spokenSegment,
      startTime: lockedSegment.startTime,
      endTime: lockedSegment.endTime,
      attentionHook: act.attentionHook,
      visualAction: act.visualAction.trim(),
      cameraMotion: act.cameraMotion,
      palette: [...act.palette]
    });
  }
  return normalized;
}

export async function generateStoryboard(script, subtitleBeats, {
  profile = {}, durationSeconds, narrationSegments, generateText
} = {}) {
  const beats = normalizeSubtitleBeats(script, subtitleBeats);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 ||
      durationSeconds > STORYBOARD_MAX_DURATION_SECONDS) {
    throw new RangeError(`Narration duration must be within 0..${STORYBOARD_MAX_DURATION_SECONDS} seconds.`);
  }
  const expectedSegments = buildNarrationSegments(script, beats, durationSeconds);
  const segments = narrationSegments || expectedSegments;
  if (segments.length !== STORYBOARD_ACT_COUNT ||
      segments.some((segment, index) => {
        const expected = expectedSegments[index];
        return !segment || segment.actIndex !== expected.actIndex ||
          segment.startTime !== expected.startTime || segment.endTime !== expected.endTime ||
          segment.spokenSegment !== expected.spokenSegment;
      })) {
    throw new TypeError('Narration segments must exactly match the locked script and measured audio duration.');
  }
  const wordBeats = buildWordBeatTimestamps(script, durationSeconds);
  const subtitleBeatTimings = buildSubtitleBeatTimestamps(beats, durationSeconds);
  const prompt = `Act as a schema-locked storyboard director for one vertical 9:16 YouTube Short.
Return only JSON: {"acts":[{"actIndex":0,"spokenSegment":"locked source words","startTime":0,"endTime":6,"attentionHook":"pattern_interrupt_zoom","visualAction":"...","cameraMotion":"slow_push_in","palette":["#071019","#RRGGBB","#RRGGBB"]}]}.
Create exactly four acts, in source order, one for each provided narration segment. Copy each segment's actIndex, spokenSegment, startTime, and endTime exactly; never alter, reorder, paraphrase, or omit them. attentionHook must be one of ${JSON.stringify([...ATTENTION_HOOKS])}; cameraMotion must be one of ${JSON.stringify([...CAMERA_MOTIONS])}. Give each act a retention-engineered, concrete illustration with characters, symbols, and props acting out those exact words, plus three high-contrast hex colors matching its emotion. Keep the #071019 background visible; no captions, labels, counters, or text in illustrations. Channel: ${profile.channelTitle || ''}; niche: ${profile.niche || ''}; language: ${profile.language || ''}; visual direction: ${profile.toneAndStyle || ''}.
Script: ${script}
Exact subtitle beat timestamps: ${JSON.stringify(subtitleBeatTimings)}
Exact word-beat timestamps: ${JSON.stringify(wordBeats)}
Locked narration segments: ${JSON.stringify(segments)}.`;
  try {
    const responseText = generateText
      ? await generateText(prompt)
      : await withGeminiModels(GEMINI_TEXT_MODELS, async (apiKey, model) => {
        const ai = createGeminiClient(apiKey);
        const response = await ai.models.generateContent({
          model, contents: prompt,
          config: { responseMimeType: 'application/json', temperature: 0.65 }
        });
        return response.text || '';
      });
    return validateStoryboardResponse(parseJson(responseText), segments);
  } catch (error) {
    console.warn('Storyboard Director failed; using a script-aligned offline storyboard.');
    return fallbackStoryboard(expectedSegments);
  }
}

function validateAnimationResponse(result, storyboard) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.animations)) {
    throw new TypeError('Canvas animator response must contain an animations array.');
  }
  if (result.animations.length !== storyboard.length) {
    throw new TypeError(`Canvas animator must return exactly ${storyboard.length} acts.`);
  }
  return result.animations.map((animation, index) => {
    if (animation?.actIndex !== index) {
      throw new TypeError(`Canvas animation for act ${index + 1} must have actIndex ${index}.`);
    }
    if (!validateCanvasAnimationCode(animation.code)) {
      throw new TypeError(`Canvas animation for act ${index + 1} failed Canvas code validation.`);
    }
    return animation.code;
  });
}

export async function generateCanvasAnimations(storyboard, { profile = {}, generateText } = {}) {
  if (!Array.isArray(storyboard) || storyboard.length !== STORYBOARD_ACT_COUNT ||
      storyboard.some((act, index) => act?.actIndex !== index ||
        typeof act.spokenSegment !== 'string' || !act.spokenSegment.trim())) {
    throw new TypeError(`Canvas animator requires exactly ${STORYBOARD_ACT_COUNT} locked narration acts.`);
  }
  const prompt = `Write exactly four original JavaScript function bodies for a 2D Canvas story animation, one per locked storyboard act.
Return only JSON shaped {"animations":[{"actIndex":0,"code":"..."}]} with exactly four entries ordered 0-3.
Each code string is the body of (ctx, w, h, t, progress), where progress is clamped from 0.0 to 1.0 using only that act's exact startTime/endTime. Depict that act's exact spokenSegment with large (380-520px on a 540x960 canvas), bold, high-contrast vector characters and props. Do not use generic repeated circles or pause icons. Use smooth motion, save/restore context, and its palette. Canvas background is already #071019; never cover it with opaque full-canvas fillRect overlays and never draw text, captions, labels, or percentage counters. Never use fillRect(0, 0, w, h). Use only Canvas 2D path/shape drawing and Math. No imports, globals, timers, unbounded loops, or external access. Channel context: ${profile.channelTitle || ''}; niche: ${profile.niche || ''}; language: ${profile.language || ''}.
Locked storyboard with exact segment timing: ${JSON.stringify(storyboard)}`;
  try {
    let correctionPrompt = prompt;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const responseText = generateText
        ? await generateText(correctionPrompt)
        : await withGeminiModels(GEMINI_TEXT_MODELS, async (apiKey, model) => {
          const ai = createGeminiClient(apiKey);
          const response = await ai.models.generateContent({
            model, contents: correctionPrompt,
            config: { responseMimeType: 'application/json', temperature: 0.8 }
          });
          return response.text || '';
        });
      try {
        return validateAnimationResponse(parseJson(responseText), storyboard);
      } catch (error) {
        if (attempt === 1) throw error;
        correctionPrompt = `${prompt}

Correction required: Your previous response failed with this exact JSON parsing or validation issue: ${error.message}. Return a complete corrected JSON object with exactly four ordered animations. Ensure each code string passes the Canvas animation requirements.`;
      }
    }
  } catch (error) {
    console.warn(`Gemini Canvas animation generation failed (${error.message}); using offline vector illustrations.`);
    return storyboard.map((act, index) => buildFallbackVectorCode(act, index));
  }
}

export async function generateScriptDraft(prompt, generateText, validateDraft = (result) => {
  const words = typeof result.script === 'string' ? scriptWordCount(result.script) : 0;
  return words >= 55 && words <= 70 ? null : `the script has ${words} words instead of 55-70`;
}) {
  let correctionPrompt = prompt;
  for (let correction = 0; correction <= MAX_DRAFT_CORRECTIONS; correction += 1) {
    const response = await generateText(correctionPrompt);
    let result;
    try {
      result = parseJson(response);
    } catch (error) {
      if (correction === MAX_DRAFT_CORRECTIONS) {
        throw new Error(`Generated Short returned invalid JSON after ${MAX_DRAFT_CORRECTIONS} corrections: ${error.message}`);
      }
      correctionPrompt = `${prompt}

Correction required: The previous response was not valid JSON. Return a complete, valid JSON object only, with no Markdown fences or extra text.`;
      continue;
    }
    result = removeTitleEchoFromDraft(result);
    const issue = validateDraft(result);
    if (!issue) return result;
    if (correction === MAX_DRAFT_CORRECTIONS) {
      const fallbackIssue = issue === 'every spoken sentence must contain 11-14 words'
        ? validateDraft(result, { allowSentenceWordCountVariance: true })
        : issue;
      if (!fallbackIssue) {
        console.warn('Generated Short accepted with uneven sentence lengths after corrective attempts.');
        return result;
      }
      throw new Error(`Generated Short failed validation after ${MAX_DRAFT_CORRECTIONS} corrections: ${fallbackIssue}.`);
    }
    const rejectedTitles = /similar to a recent video/i.test(issue)
      ? [result.title, result.topic].filter(Boolean)
      : [];
    const sentenceWordCounts = issue === 'every spoken sentence must contain 11-14 words'
      ? splitSentences(result.script).map(scriptWordCount)
      : null;
    const wordCountCorrection = sentenceWordCounts
      ? `Current space-separated word counts by sentence: ${JSON.stringify(sentenceWordCounts)}. Rewrite exactly 12 words per sentence (60 words total), preserving meaning and flow. Update subtitleBeats and scenes[i].sentence to match each sentence exactly, and set loopEnding to sentence five.`
      : '';
    const targetWordCount = sentenceWordCounts ? '' : 'Target 62 words and ';
    correctionPrompt = `${prompt}

Correction required: ${issue}. ${wordCountCorrection} Rewrite the complete JSON to satisfy every requested script, hook, loop, topic-uniqueness, scene-query, and alignment constraint. The title is metadata only: never speak or repeat it verbatim in the script. Start the spoken opening directly with the story action. ${targetWordCount}keep subtitleBeats and scenes aligned exactly to the rewritten script.
${rejectedTitles.length ? `Do not reuse these rejected title or topic strings: ${JSON.stringify(rejectedTitles)}.` : ''}
Previous JSON: ${JSON.stringify(result)}`;
  }
  throw new Error('Unable to generate a valid Short draft.');
}

const OFFLINE_HINDI_DNA_POOL = {
  mindfulness: [
    {
      topic: 'विचारों को बिना जज किए देखना',
      title: 'मन को देखने का छोटा अभ्यास',
      hook: 'विचारों को देखो',
      sentences: [
        'जब विचार तेज़ दौड़ें, उन्हें रोकने की जगह धीरे से देखना शुरू करो।',
        'एक शांत साँस लो, और अपने कंधों को बिना जल्दी नीचे आने दो।',
        'फिर कमरे की तीन आवाज़ें सुनो, जैसे मन को वर्तमान का पता मिलता हो।',
        'कागज़ पर अगला छोटा काम लिखो, पूरा जीवन सुलझाने का दबाव मत बनाओ।',
        'जब ध्यान फिर भटके, उसी साँस पर लौटो; शुरुआत हमेशा यहीं से होती है।'
      ],
      visuals: [
        'person observing thoughts beside a quiet night window',
        'relaxed shoulders during one slow breathing exercise',
        'rain and a clock heard in a calm room',
        'small handwritten task card beside a cup of tea',
        'person looking outside and gently returning attention to breathing'
      ]
    },
    {
      topic: 'बड़े काम को छोटे कदमों में बाँटना',
      title: 'काम शुरू करने का आसान तरीका',
      hook: 'छोटा कदम चुनो',
      sentences: [
        'जब काम बहुत बड़ा लगे, पहला कदम लिखकर शुरुआत को छोटा बनाओ।',
        'फिर पाँच मिनट तय करो, और केवल उसी आसान हिस्से पर ध्यान दो।',
        'कोई विचार बीच में आए, उसे नोट करो, लेकिन अभी उसका पीछा मत करो।',
        'छोटा भाग पूरा होने पर अपनी मेहनत मानो, फिर अगला भाग चुनो।',
        'धीरे बढ़ता काम भी आगे बढ़ता है, इसलिए आज बस शुरुआत दोहराओ।'
      ],
      visuals: [
        'large task broken into a few handwritten steps',
        'five minute timer beside one simple open notebook',
        'passing thought written on a separate note card',
        'completed checklist beside a calm focused person',
        'small steady footsteps moving toward a clear path'
      ]
    },
    {
      topic: 'दूसरों से तुलना छोड़कर अपनी दिशा चुनना',
      title: 'अपनी रफ्तार पहचानने का अभ्यास',
      hook: 'अपनी दिशा चुनो',
      sentences: [
        'दूसरों की रफ्तार देखकर बेचैनी हो, तो अपनी आज की दिशा फिर देखो।',
        'कल की तुलना छोड़ो, और अपने पिछले छोटे प्रयास को साफ़ याद करो।',
        'एक ऐसी आदत चुनो, जिसे व्यस्त दिन में भी आसानी से निभा सको।',
        'उसे कैलेंडर पर चिन्हित करो, ताकि प्रगति आँखों के सामने दिखाई दे।',
        'कुछ दिन छूट जाएँ, तो नई शुरुआत करो; एक विराम पूरी कहानी नहीं।'
      ],
      visuals: [
        'two different walking paths with one person choosing their route',
        'old notebook showing a small completed personal effort',
        'simple daily habit reminder on a clean desk',
        'calendar with one modest habit marked clearly',
        'person restarting a calm walk after a short pause'
      ]
    },
    {
      topic: 'रात की चिंता को सुबह तक स्थगित करना',
      title: 'रात के विचारों को जगह दो',
      hook: 'चिंता को लिखो',
      sentences: [
        'रात में चिंता उभरे, तो उसे कागज़ पर उतारकर मन को थोड़ी जगह दो।',
        'एक पंक्ति में लिखो, तुम्हें किस बात का उत्तर अभी चाहिए।',
        'दूसरी पंक्ति में लिखो, कौन सी बात सुबह तक प्रतीक्षा कर सकती है।',
        'कागज़ बंद करके, अपनी साँस की धीमी आवाज़ पर ध्यान वापस लाओ।',
        'आराम से सोने की तैयारी करो, सुबह तुम्हें नया समय और दृष्टि मिलेगी।'
      ],
      visuals: [
        'person writing evening thoughts beside a warm bedside lamp',
        'one short unanswered question written on a bedside page',
        'second notebook line marked for a calm morning review',
        'closed journal beside a person taking one quiet breath',
        'soft sunrise through a bedroom window and fresh morning light'
      ]
    }
  ],
  spiritual: [
    {
      topic: 'कर्म पर ध्यान और परिणाम को स्वीकारना',
      title: 'कर्म पर ध्यान रखने की सीख',
      hook: 'कर्म पर ध्यान',
      sentences: [
        'गीता की एक सीख हमें अपने प्रयास पर ध्यान देना याद दिलाती है।',
        'सुबह ऐसा छोटा काम चुनो, जिसे पूरी ईमानदारी से पूरा कर सको।',
        'प्रशंसा मिले तो आभार रखो, और आलोचना आए तो सीख खोजो।',
        'दिन ढले, देखो तुम्हारा निर्णय तुम्हारे चुने हुए मूल्यों के करीब रहा।',
        'कल फिर एक सही कर्म चुनो, अभ्यास नई सुबह से शुरू होता है।'
      ],
      visuals: [
        'open Bhagavad Gita beside a quiet sunrise lamp',
        'person beginning one careful piece of morning work',
        'balanced notes of gratitude and constructive feedback',
        'evening reflection beside a handwritten values list',
        'fresh sunrise and a person choosing a purposeful first step'
      ]
    },
    {
      topic: 'कृतज्ञता को सेवा में बदलना',
      title: 'कृतज्ञता को छोटे कर्म में बदलो',
      hook: 'सेवा से शुरुआत',
      sentences: [
        'पूजा के बाद एक क्षण ठहरो, और आज के अपने संकल्प को याद करो।',
        'कृतज्ञता को किसी छोटे, सच्चे व्यवहार में बदलने का निश्चय मन में करो।',
        'किसी की सहायता चुपचाप करो, फिर प्रशंसा की प्रतीक्षा करने से बचो।',
        'रात को विचारो, आज किस फैसले में धैर्य और करुणा साथ रहे।',
        'अगली सुबह फिर वही मूल्य चुनो, क्योंकि अभ्यास हर दिन नया होता है।'
      ],
      visuals: [
        'person pausing quietly after prayer beside a small lamp',
        'gratitude note beside a simple act of kindness',
        'quietly helping a neighbor carry a small basket',
        'evening journal beside a calm thoughtful face',
        'morning light falling across a fresh blank intention card'
      ]
    },
    {
      topic: 'करुणा को रोज़ की बातचीत में अपनाना',
      title: 'करुणा को बातचीत में जगह दो',
      hook: 'पहले ध्यान से सुनो',
      sentences: [
        'मंत्र का भाव समझो, फिर उसे अपने रोज़ के व्यवहार से जोड़कर देखो।',
        'यदि वह भाव करुणा सिखाए, आज किसी एक बातचीत में उसे जगह दो।',
        'उत्तर देने से पहले सुनो, और अपनी बात को सरल तथा सम्मानजनक रखो।',
        'दिन के बाद सोचो, कहाँ तुम्हारा व्यवहार तुम्हारे चुने हुए आदर्श से मिला।',
        'कल फिर अभ्यास करो, क्योंकि अच्छे विचार रोज़ के कर्मों से मजबूत होते हैं।'
      ],
      visuals: [
        'person reflecting quietly on the meaning of a mantra',
        'two people sharing a calm compassionate conversation',
        'one person listening attentively before responding',
        'journal comparing a daily choice with personal values',
        'small green plant growing beside a daily practice notebook'
      ]
    },
    {
      topic: 'धैर्य को साधना का हिस्सा मानना',
      title: 'धैर्य से मन को ठहराओ',
      hook: 'धैर्य भी साधना',
      sentences: [
        'शिव की शांत छवि देखकर, अपने भीतर के शोर को पहचानने का अभ्यास करो।',
        'हर चिंता का उत्तर तुरंत नहीं मिलता; कुछ बातों को समय देना पड़ता है।',
        'अपने नियंत्रण में जो छोटा काम है, उसे श्रद्धा और धैर्य से पूरा करो।',
        'परिणाम की जल्दी छोड़कर, आज के सही प्रयास को सम्मान देना सीखो।',
        'कल फिर शांति से शुरुआत करना, क्योंकि धैर्य भी साधना का हिस्सा है।'
      ],
      visuals: [
        'peaceful Shiva artwork beside a person sitting quietly',
        'slowly settling water reflecting a patient sunrise',
        'hands carefully completing one small meaningful task',
        'person appreciating steady effort instead of a distant result',
        'calm morning meditation with soft light and an open path'
      ]
    }
  ]
};

function isSpiritualChannel(profile) {
  return /sanatan|dharma|gita|shiva|krishna|spiritual/i.test(
    `${profile.channelTitle || ''} ${profile.niche || ''}`
  );
}

export function createOfflineShort(profile, recentVideos = []) {
  if (!['Hindi', 'Hinglish'].includes(profile.language)) {
    throw new Error(`Offline script generation is not configured for ${profile.language || 'this language'}.`);
  }
  const dna = isSpiritualChannel(profile) ? 'spiritual' : 'mindfulness';
  let lastIssue = '';
  for (const entry of OFFLINE_HINDI_DNA_POOL[dna]) {
    const result = {
      hook: entry.hook,
      topic: entry.topic,
      title: entry.title,
      script: entry.sentences.join(' '),
      loopEnding: entry.sentences.at(-1),
      description: `${entry.topic} पर एक छोटा, मौलिक विचार और अभ्यास।`,
      tags: [...(profile.metadataBlueprint?.coreTags || [])],
      subtitleBeats: [...entry.sentences],
      scenes: entry.sentences.map((sentence, index) => ({
        sentence,
        visualQuery: [profile.visualKeywordsPrefix, entry.visuals[index]].filter(Boolean).join(', '),
        action: entry.visuals[index],
        motion: 'The subject moves gently through a clear, focused frame.',
        camera: 'A slow, steady vertical tracking shot.',
        lighting: 'Soft, high-contrast natural light.'
      }))
    };
    lastIssue = validateCreativeDraft(result, recentVideos, profile.visualKeywordsPrefix);
    if (!lastIssue) return result;
  }
  throw new Error(`Offline ${dna} script pool has no valid unused draft: ${lastIssue}`);
}

export async function generateScriptWithFallback(generateGeminiDraft, generateOfflineDraft, channelId, language) {
  try {
    return await generateGeminiDraft();
  } catch (error) {
    console.warn(`Gemini script generation failed for ${channelId}; using the offline ${language} channel-DNA pool: ${error.message}`);
    return generateOfflineDraft();
  }
}

export async function generateShort(channelId, { onWriting } = {}) {
  await learnChannelPerformance(channelId);
  onWriting?.();
  const [profile, memory, recentVideos] = await Promise.all([
    ChannelProfile.findOne({ channelId }).lean(),
    BrainMemory.findOne({ channelId }).lean(),
    VideoLog.find({ channelId }).sort({ publishedAt: -1 }).limit(30).select('topic title hook script').lean()
  ]);
  if (!profile) throw new Error(`Channel profile not found for ${channelId}.`);
  const learningEnabled = Boolean(memory?.selfCorrectionEnabled);
  const rules = learningEnabled ? (memory.mistakeRules || []).join('\n') : '';
  const tactics = learningEnabled ? (memory.winningTactics || []).join('\n') : '';
  const winningBlueprint = learningEnabled ? memory?.winningBlueprint : '';
  const scorecard = learningEnabled ? memory?.performanceScorecard || [] : [];
  const nextVideoStrategy = learningEnabled ? memory?.nextVideoStrategy : '';
  const blueprint = profile.metadataBlueprint || {};
  const prompt = `Return only valid JSON with keys hook,topic,title,script,loopEnding,description,tags,scenes,subtitleBeats.
Create one YouTube Short for channel ${profile.channelTitle}. Niche: ${profile.niche}. Language: ${profile.language}.
Tone: ${profile.toneAndStyle}. Channel visual search prefix: ${profile.visualKeywordsPrefix || '(none)'}.
Create a fresh, specific topic that is not a duplicate or near-duplicate in meaning of any item in this strict do-not-repeat list. ${buildRecentTopicPrompt(recentVideos)} If your first idea overlaps, choose a different topic before writing.
Write a natural 55-70 word spoken script (target 62; count words separated by spaces) as exactly 5 complete chronological sentences, one per scene, with 11-14 words in every sentence. The total video is about 30 seconds, with each scene lasting about 6 seconds. The spoken opening and on-screen hook land in 0-2 seconds; body beats progress naturally and the loop-ending sentence belongs in the final scene. The first sentence must open in the middle of an action using a surprising contrast, a concrete number, or a strong curiosity gap. The title is metadata only: never read it aloud, repeat it verbatim, or use it as the opening sentence. Start the spoken script directly with the story action. Make the separate on-screen hook a 2-4 word visual curiosity label, at most 24 characters, that complements rather than repeats the opening spoken caption. Do not begin the hook or script with "Doston aaj hum baat karenge", "Hello guys", or "Kya aap jaante hain" (including close variants).
Keep the middle sentences crisp and specific, revealing a new detail or question with each beat. The final sentence is the seamless-loop ending: write it so its grammar and rhythm flow directly back into the opening sentence when the video restarts. Set loopEnding to that exact final sentence.
Return exactly 5 chronological scenes. Every scenes[i].sentence must exactly match subtitleBeats[i]. Every scene must include a concise, topic-relevant visualQuery tailored to that sentence and the channel visual search prefix "${profile.visualKeywordsPrefix || ''}". All five visualQuery values must be different and describe the actual subject/action in that specific sentence; do not repeat or lightly rephrase a query. Also include action, motion, camera, and lighting strings for distinct 9:16 scene direction.
subtitleBeats must contain exactly 5 spoken sentences, 11-14 words each, and together reproduce script exactly, in order, without adding or omitting words. The renderer will display each beat as dynamic 3-5 word captions.
tags must be an array of strings and include these core tags: ${(blueprint.coreTags || []).join(', ')}.
${blueprint.titleSuffix
    ? `Append this locked suffix to the title exactly: ${JSON.stringify(blueprint.titleSuffix)}.`
    : 'There is no locked title suffix; do not add one.'}
${blueprint.fixedDescriptionFooter
    ? `Append this locked footer to the description exactly: ${JSON.stringify(blueprint.fixedDescriptionFooter)}.`
    : 'There is no locked description footer; do not add one.'}
Winning tactics: ${tactics}. Mistake rules: ${rules}.
Channel winning blueprint: ${winningBlueprint || 'Not learned yet'}.
Historical performance scorecard (winners and underperformers): ${JSON.stringify(scorecard)}.
Next-video strategy: ${nextVideoStrategy || 'Open in motion, reveal a new specific detail in every beat, and make the last sentence loop naturally to the opening.'}.
Engineer a fast opening and clear curiosity progression for retention, a natural loop for completion/replay, and accurate channel-specific packaging. Do not promise performance, imitate another creator, or make unsupported claims.
Do not invent channel analytics or claim unsupported facts.`;
  const result = await generateScriptWithFallback(
    () => generateScriptDraft(prompt, async (draftPrompt) => {
      return withGeminiModels(GEMINI_TEXT_MODELS, async (apiKey, model) => {
        const ai = createGeminiClient(apiKey);
        const response = await ai.models.generateContent({
          model,
          contents: draftPrompt,
          config: { responseMimeType: 'application/json', temperature: 0.8 }
        });
        return response.text || '';
      });
    }, (result, options) =>
      validateCreativeDraft(result, recentVideos, profile.visualKeywordsPrefix, options)),
    () => createOfflineShort(profile, recentVideos),
    channelId,
    profile.language
  );
  if (typeof result.script !== 'string' || !result.hook || !result.title || !Array.isArray(result.tags)) {
    throw new Error('Gemini returned an incomplete script.');
  }
  result.scenePrompts = normalizeScenePrompts(result, profile);
  result.visualQueries = normalizeVisualQueries(result, profile);
  result.subtitleBeats = normalizeSubtitleBeats(result.script, result.subtitleBeats);
  const suffix = String(blueprint.titleSuffix || '').trim();
  const title = String(result.title).trim();
  result.title = suffix && title.endsWith(suffix) ? title : `${title}${suffix ? ` ${suffix}` : ''}`;
  const footer = String(blueprint.fixedDescriptionFooter || '').trim();
  const description = String(result.description || '').trim();
  result.description = footer && !description.endsWith(footer) ? `${description}${description ? '\n\n' : ''}${footer}` : description;
  result.tags = [...new Set([...(result.tags || []), ...(blueprint.coreTags || [])])];
  return result;
}

export async function chatWithGemini(channelId, message, history = []) {
  const profile = await ChannelProfile.findOne({ channelId }).lean();
  if (!profile) throw new Error(`Channel profile not found for ${channelId}.`);
  const prompt = `You are Dimag AI Studio for YouTube channel "${profile.channelTitle}" (${profile.channelId}).
Use only this channel's configuration: niche=${profile.niche}, language=${profile.language}, tone=${profile.toneAndStyle}.
Do not claim access to unprovided data or use information from another channel.
Conversation: ${JSON.stringify(history.slice(-10))}\nUser: ${message}`;
  return withGeminiModels(GEMINI_TEXT_MODELS, async (apiKey, model) => {
    const ai = createGeminiClient(apiKey);
    const response = await ai.models.generateContent({ model, contents: prompt });
    return response.text || '';
  });
}
