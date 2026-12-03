import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import vm from 'node:vm';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { fileURLToPath } from 'node:url';
import { buildFallbackVectorCode, resolveStockSceneAssets, validateCanvasAnimationCode } from './visualService.js';

const execFileAsync = promisify(execFile);
const SCENE_COUNT = 5;
const CANVAS_ACT_COUNT = 4;
const SCENE_DURATION = 6;
const MAX_CANVAS_DURATION_SECONDS = 24;
export const OUTPUT_WIDTH = 540;
export const OUTPUT_HEIGHT = 960;
export const FPS = 8;
export const FFMPEG_TIMEOUT_MS = 480000;
const FRAME_COUNT = Math.round(SCENE_DURATION * FPS);
const OUTPUT_DURATION = SCENE_COUNT * SCENE_DURATION;
const CROSSFADE_SECONDS = 0.35;
const CANVAS_FRAME_TIMEOUT_MS = 350;
const CANVAS_BACKGROUND = '#071019';
const CANVAS_FRAME_PATTERN = 'vector-story-%06d.jpg';
const SERVICE_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_CAPTION_FONT = path.resolve(SERVICE_DIRECTORY, '../assets/fonts/NotoSansDevanagari.ttf');
const SYSTEM_CAPTION_FONTS = [
  '/usr/share/fonts/truetype/noto/NotoSansDevanagari-Bold.ttf',
  '/usr/share/fonts/truetype/noto/NotoSansDevanagari.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf',
  'C:\\Windows\\Fonts\\Nirmala.ttc',
  'C:\\Windows\\Fonts\\arialuni.ttf'
];

export function createJobDirectory(channelId) {
  const safeId = channelId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return fs.mkdtempSync(path.join(os.tmpdir(), `dimag_job_${safeId}_`));
}

export function resolveCaptionFontPath() {
  const configuredFont = process.env.CAPTION_FONT_PATH;
  if (configuredFont) {
    const resolved = path.resolve(configuredFont);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`CAPTION_FONT_PATH does not point to a readable font file: ${resolved}`);
    }
    return resolved;
  }
  const fontPath = [BUNDLED_CAPTION_FONT, ...SYSTEM_CAPTION_FONTS].find((candidate) =>
    fs.existsSync(candidate) && fs.statSync(candidate).isFile()
  );
  if (!fontPath) {
    throw new Error('No caption font is available. Install Noto Sans Devanagari or set CAPTION_FONT_PATH.');
  }
  return fontPath;
}

export function groupCaptionWords(beat) {
  const words = String(beat).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const groupCount = Math.ceil(words.length / 5);
  const baseSize = Math.floor(words.length / groupCount);
  const extraWords = words.length % groupCount;
  const groups = [];
  let offset = 0;
  for (let index = 0; index < groupCount; index += 1) {
    const size = baseSize + (index < extraWords ? 1 : 0);
    groups.push(words.slice(offset, offset + size));
    offset += size;
  }
  return groups;
}

function shouldShowHookBanner(hook, openingBeat) {
  const text = String(hook || '').replace(/\s+/g, ' ').trim();
  const hookWords = text.toLocaleLowerCase()
    .replace(/[\p{P}\p{S}]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  if (hookWords.length < 2 || hookWords.length > 4 || Array.from(text).length > 24) return false;

  const openingWords = String(openingBeat || '').toLocaleLowerCase()
    .replace(/[\p{P}\p{S}]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  const spokenWordCounts = new Map();
  for (const word of openingWords) {
    spokenWordCounts.set(word, (spokenWordCounts.get(word) || 0) + 1);
  }
  return !hookWords.every((word) => {
    const count = spokenWordCounts.get(word) || 0;
    if (!count) return false;
    spokenWordCounts.set(word, count - 1);
    return true;
  });
}

export function buildCaptionEvents(beats, hook, duration = OUTPUT_DURATION) {
  if (!Array.isArray(beats) || beats.length !== SCENE_COUNT) {
    throw new TypeError(`Exactly ${SCENE_COUNT} subtitle beats are required.`);
  }
  if (!Number.isFinite(duration) || duration <= 0) throw new RangeError('Caption duration must be positive.');
  const events = [];
  const cleanHook = String(hook || '').replace(/\s+/g, ' ').trim();
  if (shouldShowHookBanner(cleanHook, beats[0])) {
    events.push({ text: cleanHook, start: 0, end: Math.min(2, duration), position: 'top' });
  }
  const beatDuration = duration / beats.length;
  beats.forEach((beat, beatIndex) => {
    const captions = groupCaptionWords(beat);
    const captionDuration = beatDuration / captions.length;
    captions.forEach((words, captionIndex) => {
      const start = beatIndex * beatDuration + captionIndex * captionDuration;
      events.push({
        text: words.join(' '),
        start,
        end: start + captionDuration,
        position: 'center'
      });
    });
  });
  return events;
}

export function buildWordBeatEvents(beats, duration = OUTPUT_DURATION) {
  if (!Array.isArray(beats) || beats.length !== SCENE_COUNT) {
    throw new TypeError(`Exactly ${SCENE_COUNT} subtitle beats are required.`);
  }
  if (!Number.isFinite(duration) || duration <= 0) throw new RangeError('Caption duration must be positive.');
  const words = beats.flatMap((beat) => String(beat).trim().split(/\s+/).filter(Boolean));
  if (!words.length) throw new TypeError('Subtitle beats must contain spoken words.');
  const beatDuration = duration / words.length;
  return words.map((word, index) => ({
    word,
    start: Number((index * beatDuration).toFixed(3)),
    end: Number(((index + 1) * beatDuration).toFixed(3))
  }));
}

function drawHookBanner(ctx, hook) {
  const text = String(hook || '').replace(/\s+/g, ' ').trim();
  if (!text) return;
  const words = text.split(/\s+/);
  const lines = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (line && ctx.measureText(candidate).width > OUTPUT_WIDTH - 72) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  const visibleLines = lines.slice(0, 2);
  const boxHeight = visibleLines.length === 2 ? 126 : 86;
  ctx.save();
  ctx.fillStyle = 'rgba(2, 7, 13, 0.84)';
  ctx.strokeStyle = '#FFC857';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(24, 58, OUTPUT_WIDTH - 48, boxHeight, 18);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#F6F7F9';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  visibleLines.forEach((textLine, index) => {
    ctx.fillText(textLine, OUTPUT_WIDTH / 2, 58 + boxHeight / 2 + (index - (visibleLines.length - 1) / 2) * 38);
  });
  ctx.restore();
}

function drawWordBeatCaption(ctx, wordEvents, time) {
  const index = wordEvents.findIndex((event) => time >= event.start && time < event.end);
  if (index < 0) return;
  const visibleWords = wordEvents.slice(Math.max(0, index - 1), Math.min(wordEvents.length, index + 2));
  ctx.save();
  ctx.font = '700 43px "Noto Sans Devanagari"';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const widths = visibleWords.map((event) => ctx.measureText(event.word).width);
  const gap = 14;
  const totalWidth = widths.reduce((total, width) => total + width, 0) + gap * (visibleWords.length - 1);
  let x = Math.max(24, (OUTPUT_WIDTH - totalWidth) / 2);
  ctx.lineWidth = 4;
  ctx.strokeStyle = 'rgba(1, 5, 9, 0.95)';
  visibleWords.forEach((event, offset) => {
    const wordIndex = Math.max(0, index - 1) + offset;
    ctx.fillStyle = wordIndex === index ? '#FFC857' : '#F6F7F9';
    ctx.strokeText(event.word, x, OUTPUT_HEIGHT - 112);
    ctx.fillText(event.word, x, OUTPUT_HEIGHT - 112);
    x += widths[offset] + gap;
  });
  ctx.restore();
}

function frameTimeForAct(asset, index, time) {
  const start = Number.isFinite(asset.act?.startTime) ? asset.act.startTime : index * SCENE_DURATION;
  const end = Number.isFinite(asset.act?.endTime) ? asset.act.endTime : (index + 1) * SCENE_DURATION;
  return {
    start,
    end,
    progress: Math.max(0, Math.min(1, (time - start) / Math.max(0.001, end - start)))
  };
}

function compileCanvasAnimation(code, filename) {
  return new vm.Script(`'use strict';\n(() => {\n${code}\n})();`, { filename });
}

export async function renderStoryboardFrames({
  sceneAssets, hook, subtitleBeats, jobDir, signal, duration = OUTPUT_DURATION
}) {
  if (!Array.isArray(sceneAssets) || sceneAssets.length !== CANVAS_ACT_COUNT ||
      sceneAssets.some((asset) => asset?.type !== 'canvas')) {
    throw new TypeError(`Exactly ${CANVAS_ACT_COUNT} Canvas storyboard scenes are required.`);
  }
  if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_CANVAS_DURATION_SECONDS) {
    throw new RangeError(`Storyboard duration must be within 0..${MAX_CANVAS_DURATION_SECONDS} seconds.`);
  }
  const fontPath = resolveCaptionFontPath();
  GlobalFonts.registerFromPath(fontPath, 'Noto Sans Devanagari');
  const frames = Math.ceil(duration * FPS);
  const wordEvents = buildWordBeatEvents(subtitleBeats, duration);
  const mainCanvas = createCanvas(OUTPUT_WIDTH, OUTPUT_HEIGHT);
  const mainContext = mainCanvas.getContext('2d');
  const sceneCanvases = sceneAssets.map(() => createCanvas(OUTPUT_WIDTH, OUTPUT_HEIGHT));
  const sandboxContexts = sceneCanvases.map((sceneCanvas) =>
    vm.createContext({ w: OUTPUT_WIDTH, h: OUTPUT_HEIGHT, t: 0, progress: 0 }, {
      codeGeneration: { strings: false, wasm: false },
      microtaskMode: 'afterEvaluate'
    })
  );
  const makeContextFacade = vm.runInContext(`(bridge) => {
    'use strict';
    const context = {};
    for (const name of ['beginPath', 'closePath', 'moveTo', 'lineTo', 'bezierCurveTo',
      'quadraticCurveTo', 'arc', 'ellipse', 'rect', 'fillRect', 'strokeRect', 'fill',
      'stroke', 'save', 'restore', 'translate', 'rotate', 'scale', 'clearRect']) {
      context[name] = (...args) => bridge[name](...args);
    }
    for (const name of ['fillStyle', 'strokeStyle', 'lineWidth', 'globalAlpha',
      'shadowColor', 'shadowBlur', 'globalCompositeOperation', 'lineCap', 'lineJoin', 'miterLimit']) {
      Object.defineProperty(context, name, {
        get: () => bridge[name],
        set: (value) => { bridge[name] = value; }
      });
    }
    return context;
  }`, sandboxContexts[0], { timeout: CANVAS_FRAME_TIMEOUT_MS });
  const facades = sceneCanvases.map((sceneCanvas, index) =>
    makeContextFacade(sceneCanvas.getContext('2d'))
  );
  sandboxContexts.forEach((sandbox, index) => { sandbox.ctx = facades[index]; });
  const scripts = sceneAssets.map((asset, index) => {
    const code = validateCanvasAnimationCode(asset.animationCode)
      ? asset.animationCode
      : buildFallbackVectorCode(asset.act, index);
    try {
      return compileCanvasAnimation(code, `story-act-${index}.js`);
    } catch (error) {
      console.warn(`Canvas animation for act ${index + 1} could not be compiled; using offline vectors: ${error.message}`);
      return compileCanvasAnimation(
        buildFallbackVectorCode(asset.act, index),
        `story-act-${index}-fallback.js`
      );
    }
  });
  const fallbackUsed = new Set();
  for (let frame = 0; frame < frames; frame += 1) {
    if (signal?.aborted) throw signal.reason || new Error('Canvas rendering was aborted.');
    const time = frame / FPS;
    let actIndex = sceneAssets.findIndex((asset, index) => time < frameTimeForAct(asset, index, time).end);
    if (actIndex < 0) actIndex = sceneAssets.length - 1;
    const asset = sceneAssets[actIndex];
    const { start, end, progress } = frameTimeForAct(asset, actIndex, time);
    const sceneCanvas = sceneCanvases[actIndex];
    const sceneContext = sceneCanvas.getContext('2d');
    sceneContext.reset();
    sceneContext.fillStyle = CANVAS_BACKGROUND;
    sceneContext.fillRect(0, 0, OUTPUT_WIDTH, OUTPUT_HEIGHT);
    sandboxContexts[actIndex].t = time - start;
    sandboxContexts[actIndex].progress = progress;
    try {
      scripts[actIndex].runInContext(sandboxContexts[actIndex], { timeout: CANVAS_FRAME_TIMEOUT_MS });
    } catch (error) {
      if (!fallbackUsed.has(actIndex)) {
        console.warn(`Canvas animation for act ${actIndex + 1} failed at runtime; switching to offline vectors: ${error.message}`);
        fallbackUsed.add(actIndex);
        scripts[actIndex] = compileCanvasAnimation(
          buildFallbackVectorCode(asset.act, actIndex),
          `story-act-${actIndex}-fallback.js`
        );
      }
      sceneContext.reset();
      sceneContext.fillStyle = CANVAS_BACKGROUND;
      sceneContext.fillRect(0, 0, OUTPUT_WIDTH, OUTPUT_HEIGHT);
      scripts[actIndex].runInContext(sandboxContexts[actIndex], { timeout: CANVAS_FRAME_TIMEOUT_MS });
    }
    mainContext.reset();
    mainContext.fillStyle = CANVAS_BACKGROUND;
    mainContext.fillRect(0, 0, OUTPUT_WIDTH, OUTPUT_HEIGHT);
    const fadeIn = Math.max(0, Math.min(1, (time - start) / CROSSFADE_SECONDS));
    const fadeOut = Math.max(0, Math.min(1, (end - time) / CROSSFADE_SECONDS));
    mainContext.globalAlpha = Math.min(fadeIn, fadeOut);
    mainContext.drawImage(sceneCanvas, 0, 0);
    mainContext.globalAlpha = 1;
    if (time < 2 && shouldShowHookBanner(hook, subtitleBeats[0])) {
      mainContext.font = '700 34px "Noto Sans Devanagari"';
      drawHookBanner(mainContext, hook);
    }
    drawWordBeatCaption(mainContext, wordEvents, time);
    const frameName = `vector-story-${String(frame).padStart(6, '0')}.jpg`;
    const frameBuffer = mainCanvas.toBuffer('image/jpeg', { quality: 82 });
    if (frameBuffer.length >= 2 * 1024 * 1024) {
      throw new Error(`Rendered Canvas frame ${frameName} exceeds the 2 MB size limit.`);
    }
    await fs.promises.writeFile(path.join(jobDir, frameName), frameBuffer);
  }
  return { frameCount: frames, framePattern: path.join(jobDir, CANVAS_FRAME_PATTERN), duration };
}

export function buildAtempoFilter(audioDuration, targetDuration = OUTPUT_DURATION) {
  if (!Number.isFinite(audioDuration) || audioDuration <= 0 ||
      !Number.isFinite(targetDuration) || targetDuration <= 0) {
    throw new RangeError('Audio and target durations must be positive.');
  }
  let factor = audioDuration / targetDuration;
  const filters = [];
  while (factor > 2) {
    filters.push('atempo=2');
    factor /= 2;
  }
  while (factor < 0.5) {
    filters.push('atempo=0.5');
    factor /= 0.5;
  }
  if (Math.abs(factor - 1) > 0.001 || !filters.length) filters.push(`atempo=${factor.toFixed(5)}`);
  return filters.join(',');
}

export function buildStoryboardMuxArgs({
  framePattern, audioPath, audioDuration, hasBgm, bgmPath, outputPath, duration = OUTPUT_DURATION
}) {
  if (!framePattern || !audioPath || !outputPath) {
    throw new TypeError('Storyboard frames, voiceover audio, and output paths are required.');
  }
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y', '-filter_threads', '1',
    '-filter_complex_threads', '1', '-threads', '1',
    '-framerate', String(FPS), '-start_number', '0', '-i', framePattern,
    '-threads', '1', '-i', audioPath
  ];
  if (hasBgm) args.push('-stream_loop', '-1', '-threads', '1', '-i', bgmPath);
  const tempo = buildAtempoFilter(audioDuration, duration);
  const audioFilter = hasBgm
    ? `[1:a]${tempo},volume=1[voice];[2:a]volume=0.12[bgm];[voice][bgm]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[a]`
    : `[1:a]${tempo},alimiter=limit=0.95[a]`;
  args.push(
    '-filter_complex', audioFilter,
    '-map', '0:v:0', '-map', '[a]', '-shortest', '-t', String(duration),
    '-vf', `scale=${OUTPUT_WIDTH}:${OUTPUT_HEIGHT}:in_range=full:out_range=tv,format=yuv420p`,
    '-s', `${OUTPUT_WIDTH}x${OUTPUT_HEIGHT}`, '-r', String(FPS),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '25',
    '-pix_fmt', 'yuv420p', '-threads', '1',
    '-c:a', 'aac', '-b:a', '128k', outputPath
  );
  return args;
}

export async function probeAudioDuration(audioPath, signal) {
  const ffprobePath = process.env.FFPROBE_PATH ||
    (process.env.FFMPEG_PATH
      ? path.join(path.dirname(process.env.FFMPEG_PATH), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')
      : 'ffprobe');
  const { stdout } = await execFileAsync(ffprobePath, [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', audioPath
  ], { timeout: 30_000, maxBuffer: 1024 * 1024, signal });
  const duration = Number(stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('FFprobe returned an invalid voiceover duration.');
  return duration;
}

async function renderCanvasShort({
  sceneAssets, audioPath, durationSeconds, hook, subtitleBeats, jobDir, signal
}) {
  if (typeof audioPath !== 'string' || !fs.existsSync(audioPath)) {
    throw new TypeError('A generated voiceover audio file is required for Canvas rendering.');
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 ||
      durationSeconds > MAX_CANVAS_DURATION_SECONDS) {
    throw new RangeError(`Measured voiceover duration must be within 0..${MAX_CANVAS_DURATION_SECONDS} seconds.`);
  }
  const outputPath = path.join(jobDir, 'short_output.mp4');
  const frames = Array.from({ length: Math.ceil(durationSeconds * FPS) }, (_, index) =>
    path.join(jobDir, `vector-story-${String(index).padStart(6, '0')}.jpg`)
  );
  let rendered = false;
  try {
    const audioDuration = await probeAudioDuration(audioPath, signal);
    if (Math.abs(audioDuration - durationSeconds) > 0.05) {
      throw new Error(`Measured voiceover duration changed from ${durationSeconds.toFixed(3)}s to ${audioDuration.toFixed(3)}s before rendering.`);
    }
    const frameResult = await renderStoryboardFrames({
      sceneAssets, hook, subtitleBeats, jobDir, signal, duration: durationSeconds
    });
    const bgmPath = process.env.OPTIONAL_BGM_PATH;
    const hasBgm = Boolean(bgmPath && fs.existsSync(bgmPath));
    const args = buildStoryboardMuxArgs({
      framePattern: frameResult.framePattern,
      audioPath,
      audioDuration,
      hasBgm,
      bgmPath,
      outputPath,
      duration: durationSeconds
    });
    await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', args, {
      timeout: FFMPEG_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      signal
    });
    rendered = true;
    return { outputPath, visualMediaIds: [] };
  } finally {
    await Promise.all([
      ...frames.map((filePath) => fs.promises.rm(filePath, { force: true })),
      ...(!rendered ? [fs.promises.rm(outputPath, { force: true })] : [])
    ]);
  }
}

function escapeFilterPath(value) {
  return path.resolve(value).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

export function buildCaptionFilter(event, fontPath, textFilePath) {
  const y = event.position === 'top' ? '150' : '(h-text_h)/2';
  return `drawtext=fontfile='${escapeFilterPath(fontPath)}':textfile='${escapeFilterPath(textFilePath)}':expansion=none:text_shaping=1:fontcolor=white:fontsize=48:borderw=2:bordercolor=black@0.9:shadowcolor=black@0.75:shadowx=2:shadowy=2:box=1:boxcolor=black@0.55:boxborderw=18:x=(w-text_w)/2:y=${y}:enable='between(t,${event.start.toFixed(3)},${event.end.toFixed(3)})'`;
}

function encodeArgs(outputPath) {
  return [
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-crf', '26',
    '-pix_fmt', 'yuv420p',
    '-threads', '1',
    '-s', `${OUTPUT_WIDTH}x${OUTPUT_HEIGHT}`,
    '-r', String(FPS),
    '-an',
    outputPath
  ];
}

const PALETTES = [
  { base: '0x102632', mid: '0x355158', accent: '0x637b74', light: '0xb49b7b' },
  { base: '0x18202d', mid: '0x3a4351', accent: '0x62697a', light: '0xb79a83' },
  { base: '0x0d2530', mid: '0x164758', accent: '0x3e737d', light: '0x91aba3' },
  { base: '0x14271f', mid: '0x294638', accent: '0x55715e', light: '0xc0ad83' },
  { base: '0x1e1b31', mid: '0x35384e', accent: '0x665c72', light: '0xc39c8b' },
  { base: '0x202534', mid: '0x394252', accent: '0x63717b', light: '0xc5ac86' },
  { base: '0x29202a', mid: '0x4d3844', accent: '0x795b59', light: '0xd0a780' },
  { base: '0x10252b', mid: '0x20515a', accent: '0x457a78', light: '0xb0b08b' }
];

function paletteForScene(asset, index) {
  const prompt = asset.prompt.toLowerCase();
  if (/\b(water|ocean|river|rain|ice|wave|lake)\b/.test(prompt)) return PALETTES[2];
  if (/\b(forest|tree|leaf|nature|garden|mountain)\b/.test(prompt)) return PALETTES[3];
  if (/\b(space|star|galaxy|cosmic|night|city|light)\b/.test(prompt)) return PALETTES[4];
  return PALETTES[index % PALETTES.length];
}

export function buildProceduralFilter(asset, index) {
  const palette = paletteForScene(asset, index);
  const phase = (index * 0.41).toFixed(2);
  return [
    `drawbox=x=42:y=210:w=708:h=560:color=${palette.mid}@0.58:t=fill`,
    `drawbox=x=330:y=665:w=430:h=610:color=${palette.accent}@0.45:t=fill`,
    `drawbox=x=0:y=72:w=792:h=160:color=${palette.light}@0.2:t=fill`,
    `crop=${OUTPUT_WIDTH}:${OUTPUT_HEIGHT}:x='36+24*sin(t*0.22+${phase})':y='64+40*cos(t*0.18+${phase})'`,
    'eq=brightness=-0.12:contrast=1.08:saturation=1.12',
    'setsar=1',
    'format=yuv420p'
  ].join(',');
}

export function buildSceneFfmpegArgs(outputPath, asset, index) {
  const palette = paletteForScene(asset, index);
  const source = `color=c=${palette.base}:s=792x1408:r=${FPS}:d=${SCENE_DURATION}`;
  return [
    '-hide_banner', '-loglevel', 'error',
    '-y', '-filter_threads', '1', '-threads', '1', '-f', 'lavfi', '-i', source,
    '-vf', buildProceduralFilter(asset, index),
    '-frames:v', String(FRAME_COUNT),
    ...encodeArgs(outputPath)
  ];
}

export function buildVideoFilter(index) {
  const phase = (index * 0.41).toFixed(2);
  return [
    `scale=792:1408:force_original_aspect_ratio=increase:flags=fast_bilinear`,
    `crop=${OUTPUT_WIDTH}:${OUTPUT_HEIGHT}:x='36+24*sin(t*0.22+${phase})':y='64+40*cos(t*0.18+${phase})'`,
    'eq=brightness=-0.12:contrast=1.08:saturation=1.12',
    `fps=${FPS}`,
    'setsar=1',
    'format=yuv420p'
  ].join(',');
}

export function buildVideoFfmpegArgs(outputPath, videoPath, index) {
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-filter_threads', '1', '-threads', '1', '-stream_loop', '-1', '-i', videoPath,
    '-vf', buildVideoFilter(index),
    '-frames:v', String(FRAME_COUNT),
    ...encodeArgs(outputPath)
  ];
}

export function buildImageVideoFilter(index) {
  const direction = index % 2 === 0;
  const x = direction
    ? `(iw-iw/zoom)*on/${FRAME_COUNT}`
    : `(iw-iw/zoom)*(1-on/${FRAME_COUNT})`;
  return [
    'scale=792:1408:force_original_aspect_ratio=increase:flags=fast_bilinear',
    'crop=792:1408',
    `zoompan=z='min(1+0.04*on/${FRAME_COUNT},1.04)':x='${x}':y='(ih-ih/zoom)/2':d=1:s=${OUTPUT_WIDTH}x${OUTPUT_HEIGHT}:fps=${FPS}`,
    'eq=brightness=-0.08:contrast=1.05:saturation=1.08',
    'setsar=1',
    'format=yuv420p'
  ].join(',');
}

export function buildImageFfmpegArgs(outputPath, imagePath, index) {
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-filter_threads', '1', '-threads', '1',
    '-loop', '1', '-framerate', String(FPS), '-i', imagePath,
    '-vf', buildImageVideoFilter(index),
    '-frames:v', String(FRAME_COUNT),
    ...encodeArgs(outputPath)
  ];
}

export function buildConcatFfmpegArgs(manifestPath, outputPath) {
  return [
    '-hide_banner', '-loglevel', 'error', '-y', '-threads', '1',
    '-f', 'concat', '-safe', '0', '-i', manifestPath,
    '-c', 'copy', outputPath
  ];
}

export function buildConcatManifest(segmentPaths) {
  return segmentPaths.map((segmentPath) => {
    const escapedPath = path.resolve(segmentPath).replace(/\\/g, '/').replace(/'/g, "'\\''");
    return `file '${escapedPath}'`;
  }).join('\n') + '\n';
}

async function renderImageScene(asset, outputPath, index, signal) {
  if (typeof asset.path !== 'string' || !fs.existsSync(asset.path)) {
    throw new TypeError(`Scene image ${index} is not available.`);
  }
  await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', buildImageFfmpegArgs(outputPath, asset.path, index), {
    timeout: FFMPEG_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    signal
  });
}

async function renderProceduralScene(asset, outputPath, index, signal) {
  await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', buildSceneFfmpegArgs(outputPath, asset, index), {
    timeout: FFMPEG_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    signal
  });
}

async function renderVideoScene(asset, outputPath, index, signal) {
  if (typeof asset.path !== 'string' || !fs.existsSync(asset.path)) {
    throw new TypeError(`Stock video scene ${index} is not available.`);
  }
  await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', buildVideoFfmpegArgs(outputPath, asset.path, index), {
    timeout: FFMPEG_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    signal
  });
}

async function renderScene(asset, index, outputPath, signal) {
  if (asset?.type === 'image') {
    await renderImageScene(asset, outputPath, index, signal);
    return outputPath;
  }
  if (asset?.type === 'video') {
    await renderVideoScene(asset, outputPath, index, signal);
    return outputPath;
  }
  if (asset?.type !== 'procedural' || typeof asset.prompt !== 'string' || !asset.prompt.trim()) {
    throw new TypeError(`Scene ${index} is not a valid procedural scene.`);
  }
  await renderProceduralScene(asset, outputPath, index, signal);
  return outputPath;
}

export function buildFinalRenderArgs({
  videoPath, audioPath, hasBgm, bgmPath, captionFilters = [], outputPath
}) {
  if (typeof videoPath !== 'string' || !videoPath) throw new TypeError('A concatenated scene video is required.');
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-filter_threads', '1', '-filter_complex_threads', '1'];
  args.push('-threads', '1', '-i', videoPath);
  args.push('-threads', '1', '-i', audioPath);
  if (hasBgm) args.push('-stream_loop', '-1', '-threads', '1', '-i', bgmPath);

  const voiceInput = 1;
  const ambientTone = `aevalsrc=0.42*sin(2*PI*110*t)+0.30*sin(2*PI*164.81*t)+0.18*sin(2*PI*220*t):s=48000:c=stereo:d=${OUTPUT_DURATION},volume=0.1,lowpass=f=900[ambient]`;
  const audioFilter = hasBgm
    ? `${ambientTone};[${voiceInput}:a]volume=1[voice];[2:a]volume=0.08[music];[ambient][music]amix=inputs=2:duration=longest:normalize=0[bed];[voice][bed]amix=inputs=2:duration=first:normalize=0[a]`
    : `${ambientTone};[${voiceInput}:a]volume=1[voice];[voice][ambient]amix=inputs=2:duration=first:normalize=0[a]`;
  args.push('-filter_complex', audioFilter);
  if (captionFilters.length) args.push('-vf', captionFilters.join(','));
  args.push(
    '-map', '0:v:0', '-map', '[a]', '-shortest',
    '-s', `${OUTPUT_WIDTH}x${OUTPUT_HEIGHT}`, '-r', String(FPS),
    '-c:v', 'libx264', '-threads', '1', '-preset', 'ultrafast',
    '-crf', '26', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', outputPath
  );
  return args;
}

export async function renderShort({
  sceneAssets, audioPath, durationSeconds, hook, subtitleBeats, jobDir, signal, excludedMediaIds = []
}) {
  if (!Array.isArray(sceneAssets) ||
      (sceneAssets.length !== SCENE_COUNT &&
        !(sceneAssets.length === CANVAS_ACT_COUNT && sceneAssets.every((asset) => asset?.type === 'canvas')))) {
    throw new TypeError(`Exactly ${SCENE_COUNT} legacy scenes or ${CANVAS_ACT_COUNT} Canvas acts are required.`);
  }
  if (sceneAssets.length === CANVAS_ACT_COUNT) {
    return renderCanvasShort({ sceneAssets, audioPath, durationSeconds, hook, subtitleBeats, jobDir, signal });
  }
  const outputPath = path.join(jobDir, 'final_short.mp4');
  const segmentPaths = sceneAssets.map((_, index) => path.join(jobDir, `segment_${index}.mp4`));
  const manifestPath = path.join(jobDir, 'scene_concat.txt');
  const concatVideoPath = path.join(jobDir, 'scene_concat.mp4');
  const captionPaths = [];
  let resolvedAssets = sceneAssets;
  let rendered = false;
  try {
    const fontPath = resolveCaptionFontPath();
    const captionEvents = buildCaptionEvents(subtitleBeats, hook);
    const captionFilters = captionEvents.map((event, index) => {
      const textPath = path.join(jobDir, `caption_${index}.txt`);
      captionPaths.push(textPath);
      fs.writeFileSync(textPath, event.text, 'utf8');
      return buildCaptionFilter(event, fontPath, textPath);
    });
    resolvedAssets = await resolveStockSceneAssets(sceneAssets, jobDir, signal, excludedMediaIds);
    const bgmPath = process.env.OPTIONAL_BGM_PATH;
    const hasBgm = Boolean(bgmPath && fs.existsSync(bgmPath));
    for (let index = 0; index < resolvedAssets.length; index += 1) {
      await renderScene(resolvedAssets[index], index, segmentPaths[index], signal);
    }
    fs.writeFileSync(manifestPath, buildConcatManifest(segmentPaths), 'utf8');
    await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', buildConcatFfmpegArgs(manifestPath, concatVideoPath), {
      timeout: FFMPEG_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      signal
    });
    const args = buildFinalRenderArgs({
      videoPath: concatVideoPath, audioPath, hasBgm, bgmPath, captionFilters, outputPath
    });
    await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', args, {
      timeout: FFMPEG_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      signal
    });
    rendered = true;
    return {
      outputPath,
      visualMediaIds: [...new Set(resolvedAssets
        .filter((asset) => (asset.type === 'video' || asset.type === 'image') && asset.mediaId)
        .map((asset) => asset.mediaId))]
    };
  } finally {
    const cleanupPaths = [
      ...segmentPaths,
      manifestPath,
      concatVideoPath,
      ...captionPaths,
      ...new Set(resolvedAssets
        .filter((asset) => asset.type === 'video' || asset.type === 'image')
        .map((asset) => asset.path))
    ];
    if (!rendered) cleanupPaths.push(outputPath);
    await Promise.all(cleanupPaths.map((filePath) => fs.promises.rm(filePath, { force: true })));
  }
}
