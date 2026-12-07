import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  fitVoiceoverDuration, generateTtsAudio, generateVoiceoverWithFallback, sanitizeNarrationText
} from './ttsService.js';
import { probeAudioDuration } from './renderService.js';

const execFileAsync = promisify(execFile);

const audioResponse = (data = 'AQID') => ({
  candidates: [{ content: { parts: [{ inlineData: { data, mimeType: 'audio/L16;rate=16000' } }] } }]
});

test('strips unsupported markdown and special characters from retry narration', () => {
  assert.equal(
    sanitizeNarrationText('**Hello #World😀!** [site](https://example.com)'),
    'Hello World! site'
  );
});

test('retries missing TTS audio with backoff and sanitized narration', async () => {
  const prompts = [];
  const backoffs = [];
  const result = await generateTtsAudio('**Hello #World😀!**', 'English', async (text) => {
    prompts.push(text);
    return prompts.length === 1 ? audioResponse('') : audioResponse();
  }, async (milliseconds) => backoffs.push(milliseconds));

  assert.deepEqual(prompts, ['**Hello #World😀!**', 'Hello World!']);
  assert.deepEqual(backoffs, [500]);
  assert.deepEqual(result.data, Buffer.from('AQID', 'base64'));
  assert.equal(result.mimeType, 'audio/L16;rate=16000');
});

test('sends only the supplied script text to TTS, without title metadata', async () => {
  const title = 'The secret mug garden';
  const script = 'A seed cracks open beneath warm soil in an ordinary coffee mug.';
  let ttsInput = '';
  await generateTtsAudio(script, 'Hindi', async (text) => {
    ttsInput = text;
    return audioResponse();
  });

  assert.equal(ttsInput, script);
  assert.notEqual(ttsInput, `${title} ${script}`);
});

test('uses the offline voice provider after Gemini TTS fails', async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(message);
  let offlineCalls = 0;
  try {
    const result = await generateVoiceoverWithFallback(
      async () => { throw new Error('Gemini FAILED_PRECONDITION.'); },
      async () => {
        offlineCalls += 1;
        return { audioPath: 'offline-voice.mp3', durationSeconds: 12 };
      }
    );
    assert.deepEqual(result, { audioPath: 'offline-voice.mp3', durationSeconds: 12 });
    assert.equal(offlineCalls, 1);
    assert.match(warnings[0], /local eSpeak-NG/);
  } finally {
    console.warn = originalWarn;
  }
});

test('surfaces an explicit failure when both Gemini and offline TTS fail', async () => {
  await assert.rejects(
    generateVoiceoverWithFallback(
      async () => { throw new Error('Gemini unavailable.'); },
      async () => { throw new Error('spawn espeak-ng ENOENT'); }
    ),
    /Gemini TTS and local eSpeak-NG both failed.*spawn espeak-ng ENOENT/
  );
});

test('retries transient fetch and abort errors before returning TTS audio', async () => {
  for (const error of [
    new Error('Non-retryable exception sending request'),
    Object.assign(new Error('The request timed out'), { name: 'AbortError' }),
    Object.assign(new Error('Response timeout'), { status: 408 })
  ]) {
    const backoffs = [];
    let calls = 0;
    const result = await generateTtsAudio('Narration', 'English', async () => {
      calls += 1;
      if (calls === 1) throw error;
      return audioResponse();
    }, async (milliseconds) => backoffs.push(milliseconds));

    assert.equal(result.data.length, 3);
    assert.equal(calls, 2);
    assert.deepEqual(backoffs, [500]);
  }
});

test('caps empty-audio retries at three attempts with exponential backoff', async () => {
  const prompts = [];
  const backoffs = [];
  await assert.rejects(
    generateTtsAudio('**Narration**', 'English', async (text) => {
      prompts.push(text);
      return audioResponse('');
    }, async (milliseconds) => backoffs.push(milliseconds)),
    /Gemini TTS returned no audio after 3 attempts/
  );

  assert.equal(prompts.length, 3);
  assert.deepEqual(prompts, ['**Narration**', 'Narration', 'Narration']);
  assert.deepEqual(backoffs, [500, 1000]);
});

test('tempo-fits audio over 24 seconds and returns its probed final duration', async () => {
  const jobDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dimag_tts_tempo_test_'));
  const sourcePath = path.join(jobDir, 'long-voice.wav');
  const outputPath = path.join(jobDir, 'voiceover.mp3');
  try {
    await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
      '-i', 'anullsrc=r=48000:cl=stereo', '-t', '25',
      '-c:a', 'pcm_s16le', sourcePath
    ], { timeout: 30_000, maxBuffer: 1024 * 1024 });
    const durationSeconds = await fitVoiceoverDuration(sourcePath, outputPath);
    assert.ok(durationSeconds <= 24);
    assert.ok(durationSeconds >= 23.7);
    assert.equal(durationSeconds, await probeAudioDuration(outputPath));
  } finally {
    await fs.rm(jobDir, { recursive: true, force: true });
  }
});
