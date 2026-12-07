import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildRecentTopicPrompt,
  buildNarrationSegments,
  buildSubtitleBeatTimestamps,
  buildWordBeatTimestamps,
  createOfflineShort,
  findSimilarRecentTopic,
  generateCanvasAnimations,
  generateScriptWithFallback,
  generateStoryboard,
  generateScriptDraft,
  normalizeScenePrompts,
  normalizeSubtitleBeats,
  normalizeVisualQueries,
  STORYBOARD_MAX_DURATION_SECONDS,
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
    hook: 'Mug garden mystery',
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

test('builds valid non-repeating offline drafts from each Hindi channel DNA pool', () => {
  for (const profile of [
    {
      channelTitle: 'Silent Mind Hindi',
      niche: 'Stoicism, Overthinking Relief, Mental Peace & Psychology',
      language: 'Hindi',
      visualKeywordsPrefix: 'cinematic India',
      metadataBlueprint: { coreTags: ['मन की शांति'] }
    },
    {
      channelTitle: 'Sanatan Amrit',
      niche: 'Sanatan Dharma wisdom, Bhagavad Gita teachings, and Lord Shiva & Krishna spiritual motivation',
      language: 'Hindi',
      visualKeywordsPrefix: 'devotional India',
      metadataBlueprint: { coreTags: ['सनातन'] }
    }
  ]) {
    const recentVideos = [];
    const topics = new Set();
    for (let index = 0; index < 4; index += 1) {
      const generated = createOfflineShort(profile, recentVideos);
      assert.equal(validateCreativeDraft(generated, recentVideos, profile.visualKeywordsPrefix), null);
      assert.ok(generated.scenes.every((scene) => scene.visualQuery.startsWith(profile.visualKeywordsPrefix)));
      assert.ok(generated.tags.includes(profile.metadataBlueprint.coreTags[0]));
      assert.ok(!topics.has(generated.topic));
      topics.add(generated.topic);
      recentVideos.push(generated);
    }
    assert.equal(topics.size, 4);
    assert.throws(() => createOfflineShort(profile, recentVideos), /offline .* script pool has no valid unused draft/i);
  }
});

test('switches to the offline script pool when every Gemini model and key fails', async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(message);
  let offlineCalls = 0;
  try {
    const result = await generateScriptWithFallback(
      async () => { throw Object.assign(new Error('User location is not supported.'), { status: 400 }); },
      async () => {
        offlineCalls += 1;
        return { topic: 'offline Hindi topic' };
      },
      'hindi-channel-id',
      'Hindi'
    );
    assert.deepEqual(result, { topic: 'offline Hindi topic' });
    assert.equal(offlineCalls, 1);
    assert.match(warnings[0], /offline Hindi channel-DNA pool/);
  } finally {
    console.warn = originalWarn;
  }
});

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

test('gives sentence-specific word counts when correcting spoken sentences', async () => {
  const invalidBeats = [...scenes];
  invalidBeats[0] = 'The gardener drops one tiny seed into an ordinary mug.';
  invalidBeats[1] = 'Warm steam softly softens the soil while hidden roots begin reaching downward.';
  const invalidDraft = validDraft({
    script: invalidBeats.join(' '),
    subtitleBeats: invalidBeats,
    loopEnding: invalidBeats.at(-1),
    scenes: invalidBeats.map((sentence, index) => ({
      ...validDraft().scenes[index],
      sentence,
      visualQuery: `distinct scene ${index + 1} ${sentence}`
    }))
  });
  const prompts = [];
  let calls = 0;
  const result = await generateScriptDraft(
    'Create a Short.',
    async (prompt) => {
      prompts.push(prompt);
      return JSON.stringify(calls++ === 0 ? invalidDraft : validDraft());
    },
    validateCreativeDraft
  );

  assert.equal(result.script, scenes.join(' '));
  assert.match(prompts[1], /space-separated word counts by sentence: \[10,12,11,11,11\]/);
  assert.match(prompts[1], /exactly 12 words per sentence \(60 words total\)/);
});

test('accepts a structurally valid draft after retries fail only sentence word counts', async () => {
  const unevenBeats = [...scenes];
  unevenBeats[0] = 'The gardener drops one tiny seed into an ordinary mug.';
  unevenBeats[1] = 'Warm steam softly softens the soil while hidden roots begin reaching downward.';
  const unevenDraft = validDraft({
    script: unevenBeats.join(' '),
    subtitleBeats: unevenBeats,
    loopEnding: unevenBeats.at(-1),
    scenes: unevenBeats.map((sentence, index) => ({
      ...validDraft().scenes[index],
      sentence,
      visualQuery: `distinct scene ${index + 1} ${sentence}`
    }))
  });
  let calls = 0;
  const result = await generateScriptDraft(
    'Create a Short.',
    async () => {
      calls += 1;
      return JSON.stringify(unevenDraft);
    },
    (candidate, options) => validateCreativeDraft(candidate, [], '', options)
  );

  assert.equal(calls, 6);
  assert.equal(result.script, unevenDraft.script);
  assert.equal(validateCreativeDraft(result), 'every spoken sentence must contain 11-14 words');
  assert.equal(
    validateCreativeDraft(result, [], '', { allowSentenceWordCountVariance: true }),
    null
  );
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

test('strips a title echoed at the start of the script and synchronizes its first beat', async () => {
  const opening = 'Gardener waits as one tiny seed drops into an ordinary coffee mug beside the kitchen window.';
  const subtitleBeats = [opening, ...scenes.slice(1)];
  const duplicate = validDraft({
    title: 'Gardener waits',
    script: subtitleBeats.join(' '),
    subtitleBeats,
    loopEnding: subtitleBeats.at(-1),
    scenes: subtitleBeats.map((sentence, index) => ({
      sentence,
      visualQuery: `distinct scene ${index + 1} ${sentence}`,
      action: sentence,
      motion: 'A clear subject moves through the frame.',
      camera: 'A slow, steady tracking shot.',
      lighting: 'Soft, natural morning light.'
    }))
  });
  const result = await generateScriptDraft(
    'Create a Short.',
    async () => JSON.stringify(duplicate),
    validateCreativeDraft
  );

  assert.match(result.script, /^As one tiny seed/);
  assert.equal(result.subtitleBeats[0], 'As one tiny seed drops into an ordinary coffee mug beside the kitchen window.');
  assert.equal(result.scenes[0].sentence, result.subtitleBeats[0]);
  assert.equal(validateCreativeDraft(result), null);
});

test('regenerates a script whose entire opening sentence repeats the title', async () => {
  const title = scenes[0];
  const duplicate = validDraft({
    title,
    script: [title, ...scenes.slice(1)].join(' '),
    subtitleBeats: [title, ...scenes.slice(1)],
    loopEnding: scenes.at(-1),
    scenes: [title, ...scenes.slice(1)].map((sentence, index) => ({
      sentence,
      visualQuery: `distinct scene ${index + 1} ${sentence}`,
      action: sentence,
      motion: 'A clear subject moves through the frame.',
      camera: 'A slow, steady tracking shot.',
      lighting: 'Soft, natural morning light.'
    }))
  });
  const prompts = [];
  let calls = 0;
  const result = await generateScriptDraft('Create a Short.', async (prompt) => {
    prompts.push(prompt);
    return JSON.stringify(calls++ === 0 ? duplicate : validDraft());
  }, validateCreativeDraft);

  assert.equal(calls, 2);
  assert.match(prompts[1], /title is metadata only: never speak or repeat it verbatim/i);
  assert.doesNotMatch(
    result.script,
    new RegExp(`^${result.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i')
  );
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
  weakOpening.hook = 'Hello guys';
  assert.match(validateCreativeDraft(weakOpening), /forbidden weak introduction/);
  const longHook = validDraft({ hook: 'A curiosity hook that is too long' });
  assert.match(validateCreativeDraft(longHook), /2-4 words and at most 24 characters/);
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
    hook: 'Vanished coast mystery',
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

test('builds ordered word and subtitle beat timestamps against measured narration duration', () => {
  const words = buildWordBeatTimestamps('One two three four', STORYBOARD_MAX_DURATION_SECONDS);
  assert.deepEqual(words.map(({ word }) => word), ['One', 'two', 'three', 'four']);
  assert.equal(words[0].start, 0);
  assert.equal(words[0].end, words[1].start);
  assert.equal(words.at(-1).end, STORYBOARD_MAX_DURATION_SECONDS);
  const beatTimes = buildSubtitleBeatTimestamps(scenes, 19.7);
  assert.equal(beatTimes[0].startTime, 0);
  assert.equal(beatTimes.at(-1).endTime, 19.7);
  assert.ok(beatTimes.every((beat, index) => index === 0 || beat.startTime === beatTimes[index - 1].endTime));
});

test('directs four storyboard acts without changing locked speech or measured timestamps', async () => {
  const subtitleBeats = scenes;
  const script = subtitleBeats.join(' ');
  const narrationSegments = buildNarrationSegments(script, subtitleBeats, 19.7);
  const hooks = ['pattern_interrupt_zoom', 'contrast_split', 'spotlight_reveal', 'payoff_loop'];
  const motions = ['slow_push_in', 'pan_left_to_right', 'tilt_up_reveal', 'dramatic_pull_back'];
  const acts = narrationSegments.map((segment, index) => ({
      ...segment,
      attentionHook: hooks[index],
      visualAction: `Draw ${segment.spokenSegment}`,
      cameraMotion: motions[index],
      palette: ['#071019', '#42D9FF', '#FFC857']
  }));
  let prompt = '';
  const storyboard = await generateStoryboard(script, subtitleBeats, {
    profile: { channelTitle: 'Test channel', niche: 'Stories', language: 'Hindi' },
    durationSeconds: 19.7,
    narrationSegments,
    generateText: async (value) => {
      prompt = value;
      return JSON.stringify({ acts });
    }
  });
  assert.equal(storyboard.length, 4);
  assert.equal(storyboard[0].startTime, 0);
  assert.equal(storyboard.at(-1).endTime, 19.7);
  assert.match(prompt, /Exact word-beat timestamps/);
  assert.match(prompt, /Locked narration segments/);
  assert.deepEqual(storyboard.map(({ spokenSegment }) => spokenSegment),
    narrationSegments.map(({ spokenSegment }) => spokenSegment));
});

test('keeps script-aligned storyboards usable when the director request fails', async () => {
  const storyboard = await generateStoryboard(scenes.join(' '), scenes, {
    durationSeconds: 24,
    generateText: async () => { throw new Error('director timeout'); }
  });
  assert.equal(storyboard.length, 4);
  assert.ok(storyboard.every((act) =>
    act.attentionHook && act.visualAction && act.cameraMotion && act.palette.length === 3
  ));
  assert.equal(storyboard.at(-1).endTime, 24);
});

test('falls back to keyword-driven vector code when Gemini animation code generation fails', async () => {
  const narrationSegments = buildNarrationSegments(scenes.join(' '), scenes, 24);
  const storyboard = narrationSegments.map((segment) => ({
    ...segment, attentionHook: 'pattern_interrupt_zoom',
    visualAction: 'A neural network connects', cameraMotion: 'slow_push_in',
    palette: ['#071019', '#42D9FF', '#FFC857']
  }));
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (message) => warnings.push(message);
  try {
    const animations = await generateCanvasAnimations(storyboard, {
      generateText: async () => { throw new Error('animation timeout'); }
    });
    assert.equal(animations.length, 4);
    assert.ok(animations.every(validateCanvasAnimationCode));
    assert.ok(animations.every((code) => /arc|ellipse|lineTo/.test(code)));
    assert.deepEqual(warnings, [
      'Gemini Canvas animation generation failed (animation timeout); using offline vector illustrations.'
    ]);
  } finally {
    console.warn = originalWarn;
  }
});

test('retries an invalid animation response schema with the exact issue', async () => {
  const narrationSegments = buildNarrationSegments(scenes.join(' '), scenes, 24);
  const storyboard = narrationSegments.map((segment, actIndex) => ({
    ...segment, actIndex, visualAction: 'Draw the scene'
  }));
  let calls = 0;
  let correctionPrompt = '';
  const animations = await generateCanvasAnimations(storyboard, {
    generateText: async (prompt) => {
      calls += 1;
      if (calls === 1) {
        return JSON.stringify({ animations: [] });
      }
      correctionPrompt = prompt;
      return JSON.stringify({
        animations: storyboard.map((_, actIndex) => ({
          actIndex, code: 'ctx.fillRect(12, 24, 80, 16);'
        }))
      });
    }
  });

  assert.equal(calls, 2);
  assert.match(correctionPrompt, /Canvas animator must return exactly 4 acts/);
  assert.equal(animations.length, 4);
});

test('retries malformed animation JSON with the exact parse issue', async () => {
  const narrationSegments = buildNarrationSegments(scenes.join(' '), scenes, 24);
  const storyboard = narrationSegments.map((segment, actIndex) => ({
    ...segment, actIndex, visualAction: 'Draw the scene'
  }));
  const validResponse = JSON.stringify({
    animations: storyboard.map((_, actIndex) => ({
      actIndex, code: 'ctx.fillRect(12, 24, 80, 16);'
    }))
  });
  let calls = 0;
  let correctionPrompt = '';
  const parseIssue = (() => {
    try {
      JSON.parse('not json');
    } catch (error) {
      return error.message;
    }
  })();
  const animations = await generateCanvasAnimations(storyboard, {
    generateText: async (prompt) => {
      calls += 1;
      if (calls === 1) return 'not json';
      correctionPrompt = prompt;
      return validResponse;
    }
  });

  assert.equal(calls, 2);
  assert.ok(correctionPrompt.includes(parseIssue));
  assert.equal(animations.length, 4);
  assert.ok(animations.every((code) => code === 'ctx.fillRect(12, 24, 80, 16);'));
});

test('retries invalid animation code with the exact validation issue', async () => {
  const narrationSegments = buildNarrationSegments(scenes.join(' '), scenes, 24);
  const storyboard = narrationSegments.map((segment, actIndex) => ({
    ...segment, actIndex, visualAction: 'Draw the scene'
  }));
  let calls = 0;
  let correctionPrompt = '';
  const animations = await generateCanvasAnimations(storyboard, {
    generateText: async (prompt) => {
      calls += 1;
      if (calls === 1) {
        return JSON.stringify({
          animations: storyboard.map((_, actIndex) => ({
            actIndex, code: actIndex === 0
              ? 'ctx.fillRect(0, 0, w, h);'
              : 'ctx.fillRect(12, 24, 80, 16);'
          }))
        });
      }
      correctionPrompt = prompt;
      return JSON.stringify({
        animations: storyboard.map((_, actIndex) => ({
          actIndex, code: 'ctx.fillRect(12, 24, 80, 16);'
        }))
      });
    }
  });

  assert.equal(calls, 2);
  assert.match(correctionPrompt, /Canvas animation for act 1 failed Canvas code validation/);
  assert.equal(animations.length, 4);
  assert.ok(animations.every((code) => code === 'ctx.fillRect(12, 24, 80, 16);'));
});
