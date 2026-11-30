import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildRecentTopicPrompt,
  buildWordBeatTimestamps,
  findSimilarRecentTopic,
  generateCanvasAnimations,
  generateStoryboard,
  generateScriptDraft,
  normalizeScenePrompts,
  normalizeSubtitleBeats,
  normalizeVisualQueries,
  STORYBOARD_DURATION_SECONDS,
  validateCreativeDraft
} from './geminiService.js';
import { validateCanvasAnimationCode } from './visualService.js';

const draft = (script) => JSON.stringify({ script });
const scenes = [
  'The gardener drops one tiny seed into an ordinary coffee mug.',
  'Warm steam softens the soil while hidden roots begin reaching downward.',
  'By sunrise, bright green leaves lean toward the nearby kitchen window.',
  'A careful spoonful of water keeps each new stem growing steadily.',
  'The gardener returns to the mug, where another tiny seed waits.'
];
const validDraft = (overrides = {}) => {
  const subtitleBeats = overrides.subtitleBeats || scenes;
  return {
    hook: 'What vanished before the mug cooled?',
    topic: 'A seed grows inside a coffee mug',
    title: 'The surprising coffee mug garden',
    script: subtitleBeats.join(' '),
    loopEnding: subtitleBeats[subtitleBeats.length - 1],
    description: 'A tiny indoor gardening experiment.',
    tags: ['gardening'],
    subtitleBeats,
    scenes: subtitleBeats.map((sentence, index) => ({
      sentence,
      visualQuery: `distinct scene ${index + 1} ${sentence}`,
      action: sentence,
      motion: 'A clear subject moves through the frame.',
      camera: 'A slow, steady tracking shot.',
      lighting: 'Soft, natural morning light.'
    })),
    ...overrides
  };
};

test('regenerates an overlong Gemini script before rejecting it', async () => {
  const responses = [
    draft(Array(75).fill('word').join(' ')),
    draft(Array(62).fill('word').join(' '))
  ];
  let calls = 0;
  const result = await generateScriptDraft('Create a Short.', async (prompt) => {
    if (calls > 0) assert.match(prompt, /Correction required/);
    return responses[calls++];
  });
  assert.equal(result.script.trim().split(/\s+/).length, 62);
  assert.equal(calls, 2);
});

test('reports the final word count after five corrective generations', async () => {
  let calls = 0;
  await assert.rejects(
    generateScriptDraft('Create a Short.', async () => {
      calls += 1;
      return draft(Array(75).fill('word').join(' '));
    }),
    /after 5 corrections: the script has 75 words/
  );
  assert.equal(calls, 6);
});

test('regenerates a malformed Gemini response instead of failing before correction', async () => {
  let calls = 0;
  let correctionPrompt = '';
  const result = await generateScriptDraft('Create a Short.', async (prompt) => {
    if (calls++ === 0) return '{"script":';
    correctionPrompt = prompt;
    return JSON.stringify(validDraft());
  });
  assert.equal(result.topic, validDraft().topic);
  assert.match(correctionPrompt, /previous response was not valid JSON/i);
  assert.equal(calls, 2);
});

test('does not retry Gemini transport errors as malformed JSON', async () => {
  let calls = 0;
  await assert.rejects(
    generateScriptDraft('Create a Short.', async () => {
      calls += 1;
      throw new Error('Gemini transport failed.');
    }),
    /Gemini transport failed/
  );
  assert.equal(calls, 1);
});

test('normalizes legacy scene output into five chronological visual prompts', () => {
  const scenePrompts = normalizeScenePrompts({
    script: Array.from({ length: 64 }, (_, index) => `word${index}`).join(' '),
    sceneQueries: ['A person finds a letter.', 'They open a door.', 'They run outside.', 'They celebrate.', 'They return home.']
  }, { channelTitle: 'Test channel', niche: 'Stories' });
  assert.equal(scenePrompts.length, 5);
  for (const prompt of scenePrompts) {
    for (const label of ['ACTION:', 'MOTION:', 'CAMERA:', 'LIGHTING:']) assert.ok(prompt.includes(label));
    assert.match(prompt, /cinematic 3D or 2D animation/);
  }
  assert.equal(new Set(scenePrompts).size, 5);
});

test('splits subtitles into five chronological scene beats when generated beats are invalid', () => {
  const script = scenes.join(' ');
  const beats = normalizeSubtitleBeats(script, ['one invalid beat']);
  assert.equal(beats.length, 5);
  assert.equal(beats.join(' '), script);
  assert.ok(beats.every((beat) => beat.split(/\s+/).length >= 11 && beat.split(/\s+/).length <= 14));
  assert.equal(normalizeSubtitleBeats(script, ['one invalid beat']).length, 5);
});

test('requires a retention-ready five-scene script with aligned unique visual queries', () => {
  const result = validDraft();
  assert.equal(validateCreativeDraft(result), null);
  const duplicateQuery = validDraft();
  duplicateQuery.scenes[1].visualQuery = duplicateQuery.scenes[0].visualQuery;
  assert.match(validateCreativeDraft(duplicateQuery), /visualQuery values must be distinct/);
  const misaligned = validDraft();
  misaligned.scenes[0].sentence = 'A different sentence is placed here.';
  assert.match(validateCreativeDraft(misaligned), /must align with its spoken subtitle beat/);
});

test('rejects weak openings, broken loop endings, and repeated channel topics', () => {
  const weakOpening = validDraft();
  weakOpening.hook = 'Hello guys, listen to this story.';
  assert.match(validateCreativeDraft(weakOpening), /forbidden weak introduction/);
  const brokenLoop = validDraft({ loopEnding: 'Tomorrow, we try another tiny garden.' });
  assert.match(validateCreativeDraft(brokenLoop), /loopEnding must exactly match/);
  const history = [{ title: 'A coffee mug garden', topic: 'A seed grows inside a coffee mug' }];
  assert.match(validateCreativeDraft(validDraft(), history), /too similar to a recent video/);
  assert.match(findSimilarRecentTopic(validDraft(), history), /coffee mug garden/);
});

test('includes recent video titles and distinct subtopic guidance in the prompt', () => {
  const prompt = buildRecentTopicPrompt([
    { title: 'A coffee mug garden', topic: 'A seed grows inside a coffee mug' },
    { title: 'The hidden desert coastline' }
  ]);
  assert.match(prompt, /Recent video titles to avoid/);
  assert.match(prompt, /A coffee mug garden/);
  assert.match(prompt, /completely distinct angle or subtopic/);
});

test('regenerates a topic that overlaps a recent upload before accepting a new idea', async () => {
  const history = [{ title: 'A coffee mug garden', topic: 'A seed grows inside a coffee mug' }];
  const repeated = validDraft();
  const freshSentences = [
    'An ancient map hides a coastline no sailor could find beneath desert dunes.',
    'Researchers spot the missing shore after scanning deep layers of shifting sand.',
    'Satellites reveal a buried river where ocean water once reached inland villages.',
    'Tiny fossils confirm the dry valley held waves and thriving marine life.',
    'That explains why the ancient map hides a vanished coastline beneath desert dunes.'
  ];
  const fresh = validDraft({
    hook: 'Where did this vanished shoreline go?',
    topic: 'An erased coastline emerges beneath desert dunes',
    title: 'The coastline hidden beneath desert sand',
    script: freshSentences.join(' '),
    loopEnding: freshSentences.at(-1),
    subtitleBeats: freshSentences,
    scenes: freshSentences.map((sentence, index) => ({
      sentence,
      visualQuery: `distinct map scene ${index + 1} ${sentence}`,
      action: sentence,
      motion: 'Sand shifts across a wide landscape.',
      camera: 'A slow, steady tracking shot.',
      lighting: 'Soft, natural morning light.'
    }))
  });
  let calls = 0;
  const result = await generateScriptDraft(
    'Create a Short.',
    async (prompt) => {
      if (calls > 0) {
        assert.match(prompt, /too similar to a recent video/);
        assert.match(prompt, /Do not reuse these rejected title or topic strings/);
        assert.match(prompt, /A coffee mug garden/);
      }
      return JSON.stringify(calls++ === 0 ? repeated : fresh);
    },
    (candidate) => validateCreativeDraft(candidate, history)
  );
  assert.equal(result.topic, fresh.topic);
  assert.equal(calls, 2);
});

test('adds the channel visual search prefix to every scene query', () => {
  const queries = normalizeVisualQueries(validDraft(), { visualKeywordsPrefix: 'cinematic India' });
  assert.equal(queries.length, 5);
  assert.ok(queries.every((query) => query.startsWith('cinematic India, ')));
});

test('builds ordered exact word timestamps across the 30-second narration', () => {
  const words = buildWordBeatTimestamps('One two three four', STORYBOARD_DURATION_SECONDS);
  assert.deepEqual(words.map(({ word }) => word), ['One', 'two', 'three', 'four']);
  assert.equal(words[0].start, 0);
  assert.equal(words[0].end, words[1].start);
  assert.equal(words.at(-1).end, STORYBOARD_DURATION_SECONDS);
});

test('directs five storyboard acts using exact spoken-word timing and palette fields', async () => {
  const subtitleBeats = scenes;
  const wordBeats = buildWordBeatTimestamps(subtitleBeats.join(' '));
  const acts = subtitleBeats.map((spokenWords, index) => {
    const startWord = subtitleBeats.slice(0, index).join(' ').trim().split(/\s+/).filter(Boolean).length;
    const wordCount = spokenWords.split(/\s+/).length;
    return {
      spokenWords,
      startTime: wordBeats[startWord].start,
      endTime: wordBeats[startWord + wordCount - 1].end,
      attentionHook: `Hook ${index + 1}`,
      visualAction: `Draw ${spokenWords}`,
      cameraMotion: 'Slow push in',
      palette: ['#071019', '#42D9FF', '#FFC857']
    };
  });
  let prompt = '';
  const storyboard = await generateStoryboard(subtitleBeats.join(' '), subtitleBeats, {
    profile: { channelTitle: 'Test channel', niche: 'Stories', language: 'Hindi' },
    generateText: async (value) => {
      prompt = value;
      return JSON.stringify({ acts });
    }
  });
  assert.equal(storyboard.length, 5);
  assert.equal(storyboard[0].startTime, 0);
  assert.equal(storyboard.at(-1).endTime, 30);
  assert.match(prompt, /Exact word-beat timestamps/);
  assert.ok(storyboard.every((act, index) => act.spokenWords === subtitleBeats[index]));
});

test('keeps script-aligned storyboards usable when the director request fails', async () => {
  const storyboard = await generateStoryboard(scenes.join(' '), scenes, {
    generateText: async () => { throw new Error('director timeout'); }
  });
  assert.equal(storyboard.length, 5);
  assert.ok(storyboard.every((act) =>
    act.attentionHook && act.visualAction && act.cameraMotion && act.palette.length === 3
  ));
  assert.equal(storyboard.at(-1).endTime, 30);
});

test('falls back to keyword-driven vector code when Gemini animation code generation fails', async () => {
  const storyboard = scenes.map((spokenWords, actIndex) => ({
    actIndex, spokenWords, attentionHook: 'A clear hook', visualAction: 'A neural network connects',
    cameraMotion: 'slow push in', startTime: actIndex * 6, endTime: (actIndex + 1) * 6,
    palette: ['#071019', '#42D9FF', '#FFC857']
  }));
  const animations = await generateCanvasAnimations(storyboard, {
    generateText: async () => { throw new Error('animation timeout'); }
  });
  assert.equal(animations.length, 5);
  assert.ok(animations.every(validateCanvasAnimationCode));
  assert.ok(animations.every((code) => /arc|ellipse|lineTo/.test(code)));
});
