import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import path from 'node:path';
import {
  buildAtempoFilter, FFMPEG_TIMEOUT_MS, probeAudioDuration
} from './renderService.js';
import {
  createGeminiClient, logGeminiRequestError, sanitizeGeminiError, withGeminiKey
} from './geminiApiKeys.js';

const execFileAsync = promisify(execFile);
const MAX_TTS_ATTEMPTS = 3;
const TTS_RETRY_BASE_MS = 500;
export const MAX_VOICEOVER_DURATION_SECONDS = 24;
const TEMPO_FIT_TARGET_SECONDS = 23.95;

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export async function fitVoiceoverDuration(
  sourcePath, outputPath, signal, runFfmpeg = execFileAsync, measureDuration = probeAudioDuration
) {
  const sourceDuration = await measureDuration(sourcePath, signal);
  try {
    if (sourceDuration > MAX_VOICEOVER_DURATION_SECONDS) {
      await runFfmpeg(process.env.FFMPEG_PATH || 'ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y', '-threads', '1', '-i', sourcePath,
        '-filter:a', buildAtempoFilter(sourceDuration, TEMPO_FIT_TARGET_SECONDS),
        '-codec:a', 'libmp3lame', '-b:a', '128k', outputPath
      ], { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 50 * 1024 * 1024, signal });
    } else {
      await fs.rename(sourcePath, outputPath);
    }
    const durationSeconds = await measureDuration(outputPath, signal);
    if (durationSeconds > MAX_VOICEOVER_DURATION_SECONDS) {
      throw new Error(`Tempo-fitted Gemini voiceover is ${durationSeconds.toFixed(3)}s; maximum is ${MAX_VOICEOVER_DURATION_SECONDS}s.`);
    }
    return durationSeconds;
  } catch (error) {
    await fs.rm(outputPath, { force: true });
    throw error;
  }
}

export function sanitizeNarrationText(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/^\s*>+\s?/gm, '')
    .replace(/^\s*[-+*]\s+/gm, '')
    .replace(/[*_~`#|]/g, '')
    .replace(/[^\p{L}\p{N}\s.,!?;:'’‘“”\-–—।॥]/gu, ' ')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function generateTtsAudio(script, language, generateResponse, wait = delay) {
  let narration = String(script || '');
  let lastError;
  for (let attempt = 0; attempt < MAX_TTS_ATTEMPTS; attempt += 1) {
    try {
      const response = await generateResponse(narration, language);
      const audioPart = response?.candidates
        ?.flatMap((candidate) => candidate?.content?.parts || [])
        .find((part) => typeof part?.inlineData?.data === 'string');
      const data = audioPart ? Buffer.from(audioPart.inlineData.data, 'base64') : Buffer.alloc(0);
      if (data.length) {
        return {
          data,
          mimeType: audioPart.inlineData.mimeType || 'audio/L16;rate=24000'
        };
      }
      lastError = new Error('Gemini TTS returned no audio.');
      narration = sanitizeNarrationText(script);
    } catch (error) {
      const status = Number(error?.status ?? error?.response?.status);
      if (/Configure at least one Gemini API key/.test(error?.message || '')) {
        throw sanitizeGeminiError(error);
      }
      if (status >= 400 && status < 500 && ![408, 425, 429].includes(status)) {
        logGeminiRequestError('Gemini TTS request failed', error);
        throw sanitizeGeminiError(error);
      }
      lastError = error;
    }
    if (attempt + 1 < MAX_TTS_ATTEMPTS) {
      await wait(TTS_RETRY_BASE_MS * (2 ** attempt));
    }
  }
  if (lastError?.message === 'Gemini TTS returned no audio.') {
    throw new Error(`Gemini TTS returned no audio after ${MAX_TTS_ATTEMPTS} attempts.`);
  }
  const error = lastError || new Error('Gemini TTS audio generation failed.');
  logGeminiRequestError('Gemini TTS retries exhausted', error);
  throw sanitizeGeminiError(error);
}

export async function generateVoiceoverWithFallback(generateGeminiVoiceover, generateOfflineVoiceover) {
  try {
    return await generateGeminiVoiceover();
  } catch (geminiError) {
    console.warn(`Gemini TTS failed; falling back to local eSpeak-NG: ${geminiError.message}`);
    try {
      return await generateOfflineVoiceover();
    } catch (offlineError) {
      throw new Error(
        `Gemini TTS and local eSpeak-NG both failed; upload cannot continue: ${offlineError.message}`,
        { cause: offlineError }
      );
    }
  }
}

function createPcmWav(data, rate) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22); header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

async function convertWavToVoiceover(wav, jobDir, signal) {
  const originalMp3 = path.join(jobDir, 'voiceover-original.mp3');
  const mp3 = path.join(jobDir, 'voiceover.mp3');
  try {
    await fs.rm(originalMp3, { force: true });
    await fs.rm(mp3, { force: true });
    await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y', '-threads', '1', '-i', wav,
      '-codec:a', 'libmp3lame', '-b:a', '128k', originalMp3
    ], { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 50 * 1024 * 1024, signal });
    const durationSeconds = await fitVoiceoverDuration(originalMp3, mp3, signal);
    return { audioPath: mp3, durationSeconds };
  } catch (error) {
    await fs.rm(mp3, { force: true });
    throw error;
  } finally {
    await fs.rm(originalMp3, { force: true });
  }
}

function espeakVoiceForLanguage(language) {
  return {
    Hindi: 'hi',
    Hinglish: 'hi',
    Marathi: 'mr',
    English: 'en'
  }[language] || 'en';
}

export async function generateVoiceover(script, language, jobDir, signal) {
  const wav = path.join(jobDir, 'voiceover.wav');
  const offlineWav = path.join(jobDir, 'voiceover-espeak.wav');
  return generateVoiceoverWithFallback(
    async () => {
      const { data, mimeType } = await generateTtsAudio(script, language, (narration, requestedLanguage) =>
        withGeminiKey(async (apiKey) => {
          const ai = createGeminiClient(apiKey);
          return ai.models.generateContent({
            model: process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts',
            contents: [{ parts: [{ text: `Read this ${requestedLanguage} YouTube Short script clearly and expressively:\n${narration}` }] }],
            config: {
              responseModalities: ['AUDIO'],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } }
            }
          });
        }, undefined, { logFailure: false }));
      const rate = Number(mimeType.match(/rate=(\d+)/)?.[1] || 24000);
      try {
        await fs.writeFile(wav, createPcmWav(data, rate));
        return await convertWavToVoiceover(wav, jobDir, signal);
      } finally {
        await fs.rm(wav, { force: true });
      }
    },
    async () => {
      try {
        await execFileAsync(process.env.ESPEAK_NG_PATH || 'espeak-ng', [
          '-v', espeakVoiceForLanguage(language), '-s', '145', '-w', offlineWav, script
        ], { timeout: 30_000, maxBuffer: 1024 * 1024, signal });
        return await convertWavToVoiceover(offlineWav, jobDir, signal);
      } finally {
        await fs.rm(offlineWav, { force: true });
      }
    }
  );
}
