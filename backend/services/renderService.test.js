import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  buildAtempoFilter, buildCaptionEvents, buildCaptionFilter, buildFinalRenderArgs, buildProceduralFilter,
  buildStoryboardMuxArgs, buildWordBeatEvents, renderStoryboardFrames,
  buildSceneFfmpegArgs, buildImageFfmpegArgs, buildImageVideoFilter, buildConcatFfmpegArgs,
  buildConcatManifest, buildVideoFilter, buildVideoFfmpegArgs, FFMPEG_TIMEOUT_MS,
  FPS, OUTPUT_HEIGHT, OUTPUT_WIDTH, probeAudioDuration, renderShort, resolveCaptionFontPath
} from './renderService.js';
import { createStoryboardSceneAssets, validateCanvasAnimationCode } from './visualService.js';
import { buildNarrationSegments } from './geminiService.js';

const execFileAsync = promisify(execFile);

test('builds centered 3-5 word captions with a bundled Devanagari-capable font', () => {
  const events = buildCaptionEvents(
    Array.from({ length: 5 }, () => 'one two three four five six seven'),
    'Mindful breathing starts now'
  );
  const beatCaptions = events.filter((event) => event.position === 'center');
  assert.equal(beatCaptions.length, 10);
  for (const event of beatCaptions) {
    assert.ok(event.text.split(/\s+/).length >= 3 && event.text.split(/\s+/).length <= 5);
    assert.ok(event.end > event.start);
  }
  const fontPath = resolveCaptionFontPath();
  assert.equal(fs.existsSync(fontPath), true);
  const filter = buildCaptionFilter(beatCaptions[0], fontPath, 'caption_0.txt');
  assert.match(filter, /fontfile=/);
  assert.match(filter, /text_shaping=1/);
  assert.match(filter, /fontsize=48/);
  assert.match(filter, /borderw=2:bordercolor=black@0\.9/);
  assert.match(filter, /box=1:boxcolor=black@0\.55:boxborderw=18/);
  assert.match(filter, /shadowcolor=black@0\.75/);
});

test('keeps the opening hook visible for the first two seconds', () => {
  const [hook] = buildCaptionEvents(
    Array.from({ length: 5 }, () => 'one two three four five six seven'),
    'Watch this twist'
  );
  assert.deepEqual(hook, {
    text: 'Watch this twist',
    start: 0,
    end: 2,
    position: 'top'
  });
});

test('hides invalid or opening-caption-duplicate hook banners', () => {
  const beats = [
    'Watch this twist changes everything before the gardener finds the seed.',
    'The balance scale weighs each choice.',
    'A spotlight reveals the hidden mask.',
    'Chess steps show a strategy.',
    'Two facing silhouettes listen carefully.'
  ];
  assert.equal(buildCaptionEvents(beats, 'Watch this twist').some((event) => event.position === 'top'), false);
  assert.equal(buildCaptionEvents(beats, 'A curiosity hook that is too long').some((event) => event.position === 'top'), false);
  assert.equal(buildCaptionEvents(beats, 'Garden secret').some((event) => event.position === 'top'), true);
  const duplicateWords = ['A secret sits inside this garden today.', ...beats.slice(1)];
  assert.equal(buildCaptionEvents(duplicateWords, 'Garden secret').some((event) => event.position === 'top'), false);
  assert.equal(buildCaptionEvents(['Very secret today.', ...beats.slice(1)], 'Very very secret').some((event) => event.position === 'top'), true);
});

test('places the final spoken beat in the last three seconds', () => {
  const events = buildCaptionEvents(
    Array.from({ length: 5 }, (_, index) => `scene ${index} reveals one more hidden detail`),
    'Watch the unexpected turn'
  );
  const finalBeat = events.filter((event) => event.position === 'center').slice(-2);
  assert.ok(finalBeat.at(-1).start >= 27);
  assert.equal(finalBeat.at(-1).end, 30);
});

test('balances long subtitle beats so the final caption does not collapse to one or two words', () => {
  const events = buildCaptionEvents(
    Array.from({ length: 5 }, (_, index) => index === 0
      ? 'one two three four five six seven eight nine ten eleven'
      : 'one two three'),
    ''
  );
  const firstBeatEvents = events.slice(0, 3);
  assert.deepEqual(firstBeatEvents.map((event) => event.text.split(/\s+/).length), [4, 4, 3]);
});

test('requires exactly five subtitle beats', () => {
  assert.throws(() => buildCaptionEvents(['one beat'], 'Test hook'), /Exactly 5 subtitle beats/);
  assert.throws(() => buildWordBeatEvents(['one beat']), /Exactly 5 subtitle beats/);
});

test('requires exactly five scenes before rendering', async () => {
  const sceneAssets = Array.from({ length: 4 }, (_, index) => ({ type: 'image', path: `image-${index}.jpg` }));
  await assert.rejects(
    renderShort({ sceneAssets, audioPath: '', hook: '', subtitleBeats: [], jobDir: '' }),
    /Exactly 5 legacy scenes or 4 Canvas acts/
  );
});

test('builds low-resource 540x960 8fps Canvas frames and single-pass mux arguments', () => {
  const asset = { type: 'procedural', prompt: 'A glowing mountain at night' };
  const sceneArgs = buildSceneFfmpegArgs('scene.mp4', asset, 0);
  const sceneFilter = sceneArgs[sceneArgs.indexOf('-vf') + 1];
  const finalArgs = buildFinalRenderArgs({
    videoPath: 'joined-scenes.mp4',
    audioPath: 'voice.mp3',
    hasBgm: false,
    captionFilters: [buildCaptionFilter(
      { text: 'Mindful breathing', start: 0, end: 1, position: 'center' },
      resolveCaptionFontPath(),
      'caption_0.txt'
    )],
    outputPath: 'final.mp4'
  });
  const finalFilter = finalArgs[finalArgs.indexOf('-vf') + 1];
  const argumentsText = [...sceneArgs, ...finalArgs].join(' ');
  const imageArgs = buildImageFfmpegArgs('image-scene.mp4', 'scene.jpg', 1);
  const concatArgs = buildConcatFfmpegArgs('scenes.txt', 'joined-scenes.mp4');

  assert.equal(OUTPUT_WIDTH, 540);
  assert.equal(OUTPUT_HEIGHT, 960);
  assert.equal(FPS, 8);
  assert.equal(FFMPEG_TIMEOUT_MS, 480000);
  assert.match(argumentsText, /540x960/);
  assert.ok(sceneArgs.includes('8'));
  assert.equal(sceneArgs[sceneArgs.indexOf('-preset') + 1], 'ultrafast');
  assert.equal(sceneArgs[sceneArgs.indexOf('-threads') + 1], '1');
  assert.equal(sceneArgs[sceneArgs.indexOf('-c:v') + 1], 'libx264');
  assert.equal(sceneArgs[sceneArgs.indexOf('-crf') + 1], '26');
  assert.ok(sceneArgs.includes('yuv420p'));
  assert.match(sceneFilter, /drawbox/);
  assert.match(finalArgs.join(' '), /-r 8/);
  assert.match(finalArgs.join(' '), /-threads 1/);
  assert.match(finalArgs.join(' '), /-preset ultrafast/);
  assert.match(finalArgs.join(' '), /-crf 26/);
  assert.match(concatArgs.join(' '), /-f concat .* -c copy/);
  assert.match(buildConcatManifest(['scene 1.mp4']), /file '.+scene 1\.mp4'/);
  const videoFilter = buildVideoFilter(1);
  const videoArgs = buildVideoFfmpegArgs('scene.mp4', 'stock.mp4', 1);
  assert.match(sceneFilter, /crop=540:960/);
  assert.match(sceneArgs[sceneArgs.indexOf('-i') + 1], /s=792x1408/);
  assert.match(videoFilter, /crop=540:960/);
  assert.match(videoFilter, /eq=brightness=-0\.12:contrast=1\.08:saturation=1\.12/);
  assert.match(videoArgs.join(' '), /540x960/);
  assert.match(videoArgs.join(' '), /-threads 1/);
  assert.match(buildImageVideoFilter(0), /zoompan=/);
  assert.match(buildImageVideoFilter(0), /on\/48/);
  assert.match(buildImageVideoFilter(0), /iw-iw\/zoom/);
  assert.match(buildImageVideoFilter(1), /1-on\/48/);
  assert.match(imageArgs.join(' '), /-loop 1 -framerate 8/);
  assert.equal(imageArgs[imageArgs.indexOf('-preset') + 1], 'ultrafast');
  const muxArgs = buildStoryboardMuxArgs({
    framePattern: 'vector-story-%06d.jpg', audioPath: 'voice.mp3', audioDuration: 36,
    hasBgm: true, bgmPath: 'background.mp3', outputPath: 'short_output.mp4'
  });
  assert.match(muxArgs.join(' '), /-crf 25/);
  assert.match(muxArgs.join(' '), /540x960/);
  assert.match(muxArgs.join(' '), /-framerate 8/);
  assert.match(muxArgs[muxArgs.indexOf('-filter_complex') + 1], /volume=0\.12/);
  assert.match(muxArgs[muxArgs.indexOf('-filter_complex') + 1], /alimiter=limit=0\.95/);
  assert.match(buildAtempoFilter(36), /atempo=1\.20000/);
  assert.equal(buildAtempoFilter(15, 30), 'atempo=0.50000');
  assert.deepEqual(buildWordBeatEvents([
    'one two', 'three four', 'five six', 'seven eight', 'nine ten'
  ], 10)
    .map(({ start, end }) => [start, end]).slice(0, 2), [[0, 1], [1, 2]]);
  assert.doesNotMatch(
    `${sceneFilter} ${finalFilter} ${videoFilter} ${buildProceduralFilter(asset, 0)}`,
    /geq|noise|vignette/i
  );
  assert.match(finalFilter, /drawtext=/);
  assert.match(finalArgs[finalArgs.indexOf('-filter_complex') + 1], /aevalsrc=/);
  assert.match(finalArgs[finalArgs.indexOf('-filter_complex') + 1], /volume=0\.1/);
});

test('renders four audio-locked Canvas acts in node:vm and single-pass muxes them with FFmpeg', async () => {
  const jobDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dimag_canvas_ffmpeg_smoke_'));
  const audioPath = path.join(jobDir, 'voice.wav');
  const outputPath = path.join(jobDir, 'short_output.mp4');
  const subtitleBeats = [
    'A neural network joins scattered thoughts.',
    'The balance scale weighs each choice.',
    'A spotlight reveals the hidden mask.',
    'Chess steps show a strategy.',
    'Two facing silhouettes listen carefully.'
  ];
  const script = subtitleBeats.join(' ');
  try {
    await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
      '-i', 'anullsrc=r=48000:cl=stereo', '-t', '1', '-c:a', 'pcm_s16le', audioPath
    ], { timeout: 30_000, maxBuffer: 1024 * 1024 });
    const durationSeconds = await probeAudioDuration(audioPath);
    const narrationSegments = buildNarrationSegments(script, subtitleBeats, durationSeconds);
    assert.equal(narrationSegments.length, 4);
    assert.equal(narrationSegments.at(-1).endTime, durationSeconds);
    const sceneAssets = createStoryboardSceneAssets(narrationSegments.map((segment) => ({
      ...segment, visualAction: segment.spokenSegment, cameraMotion: 'slow_push_in',
      palette: ['#071019', '#42D9FF', '#FFC857']
    })));
    const frames = await renderStoryboardFrames({
      sceneAssets, hook: 'A real Canvas smoke test', subtitleBeats, jobDir, duration: durationSeconds
    });
    assert.equal(frames.frameCount, 8);
    assert.ok(fs.existsSync(path.join(jobDir, 'vector-story-000007.jpg')));
    const args = buildStoryboardMuxArgs({
      framePattern: frames.framePattern, audioPath, audioDuration: 1,
      hasBgm: false, outputPath, duration: durationSeconds
    });
    await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', args, {
      timeout: 60_000, maxBuffer: 8 * 1024 * 1024
    });
    assert.ok(fs.statSync(outputPath).size > 1000);
    const ffprobePath = process.env.FFPROBE_PATH ||
      (process.env.FFMPEG_PATH
        ? path.join(path.dirname(process.env.FFMPEG_PATH), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')
        : 'ffprobe');
    const { stdout } = await execFileAsync(ffprobePath, [
      '-v', 'error', '-show_entries', 'stream=codec_name,width,height,r_frame_rate,pix_fmt',
      '-of', 'json', outputPath
    ]);
    const video = JSON.parse(stdout).streams.find((stream) => stream.codec_name === 'h264');
    assert.deepEqual(
      { width: video.width, height: video.height, frameRate: video.r_frame_rate, pixelFormat: video.pix_fmt },
      { width: 540, height: 960, frameRate: '8/1', pixelFormat: 'yuv420p' }
    );
  } finally {
    await fs.promises.rm(jobDir, { recursive: true, force: true });
  }
});

test('switches to offline vectors when an animation exceeds the 350ms frame sandbox limit', async () => {
  const jobDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dimag_canvas_timeout_test_'));
  const spokenWords = Array.from({ length: 4 }, (_, index) => `spoken beat ${index + 1}`);
  const subtitleBeats = Array.from({ length: 5 }, (_, index) => `subtitle beat ${index + 1}`);
  const sceneAssets = createStoryboardSceneAssets(spokenWords.map((words, index) => ({
    actIndex: index, spokenSegment: words, visualAction: words, cameraMotion: 'slow_push_in',
    startTime: index * 0.025, endTime: (index + 1) * 0.025,
    palette: ['#071019', '#42D9FF', '#FFC857']
  })));
  sceneAssets[0].animationCode = 'for (;;) {}';
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...values) => warnings.push(values.join(' '));
  try {
    const result = await renderStoryboardFrames({
      sceneAssets, hook: '', subtitleBeats, jobDir, duration: 0.125
    });
    assert.equal(result.frameCount, 1);
    assert.match(warnings.join('\n'), /switching to offline vectors/);
    assert.ok(fs.existsSync(path.join(jobDir, 'vector-story-000000.jpg')));
  } finally {
    console.warn = originalWarn;
    await fs.promises.rm(jobDir, { recursive: true, force: true });
  }
});

test('runs Canvas animation bodies with a fresh lexical scope on every frame', async () => {
  const jobDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dimag_canvas_scope_test_'));
  const spokenWords = Array.from({ length: 4 }, (_, index) => `spoken beat ${index + 1}`);
  const subtitleBeats = Array.from({ length: 5 }, (_, index) => `subtitle beat ${index + 1}`);
  const sceneAssets = createStoryboardSceneAssets(spokenWords.map((words, index) => ({
    actIndex: index, spokenSegment: words, visualAction: words, cameraMotion: 'slow_push_in',
    startTime: index * 0.2, endTime: (index + 1) * 0.2,
    palette: ['#071019', '#42D9FF', '#FFC857']
  })));
  sceneAssets[0].animationCode = [
    'const p = progress;',
    'ctx.beginPath();',
    'ctx.arc(w / 2, h / 2, 60 + p * 10, 0, Math.PI * 2);',
    "ctx.strokeStyle = '#42D9FF';",
    'ctx.stroke();'
  ].join('\n');
  assert.equal(validateCanvasAnimationCode(sceneAssets[0].animationCode), true);

  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...values) => warnings.push(values.join(' '));
  try {
    const result = await renderStoryboardFrames({
      sceneAssets, hook: '', subtitleBeats, jobDir, duration: 1
    });
    assert.equal(result.frameCount, 8);
    assert.doesNotMatch(warnings.join('\n'), /switching to offline vectors/);
    assert.ok(fs.existsSync(path.join(jobDir, 'vector-story-000007.jpg')));
  } finally {
    console.warn = originalWarn;
    await fs.promises.rm(jobDir, { recursive: true, force: true });
  }
});

test('removes render intermediates but retains audio until upload cleanup', async () => {
  const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dimag_render_test_'));
  const audioPath = path.join(jobDir, 'voiceover.mp3');
  fs.writeFileSync(audioPath, 'audio');
  const sceneAssets = Array.from({ length: 5 }, () => ({ type: 'procedural', prompt: 'test scene' }));
  sceneAssets[0] = { type: 'invalid', prompt: 'bad scene' };
  const previousPexelsKey = process.env.PEXELS_API_KEY;
  const previousPixabayKey = process.env.PIXABAY_API_KEY;
  delete process.env.PEXELS_API_KEY;
  delete process.env.PIXABAY_API_KEY;
  try {
    await assert.rejects(renderShort({
      sceneAssets,
      audioPath,
      hook: 'hook',
      subtitleBeats: Array.from({ length: 5 }, () => 'one two three four five six seven eight nine ten eleven'),
      jobDir
    }), /Scene 0 is not a valid procedural scene/);
    for (const file of ['segment_0.mp4', 'segment_4.mp4', 'scene_concat.txt', 'scene_concat.mp4',
      'caption_0.txt', 'caption_10.txt', 'voiceover.mp3', 'final_short.mp4']) {
      assert.equal(fs.existsSync(path.join(jobDir, file)), file === 'voiceover.mp3', `${file} cleanup state`);
    }
  } finally {
    fs.rmSync(jobDir, { recursive: true, force: true });
    if (previousPexelsKey === undefined) delete process.env.PEXELS_API_KEY;
    else process.env.PEXELS_API_KEY = previousPexelsKey;
    if (previousPixabayKey === undefined) delete process.env.PIXABAY_API_KEY;
    else process.env.PIXABAY_API_KEY = previousPixabayKey;
  }
});
