import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { Transform, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const PROCEDURAL_SCENE_COUNT = 5;
export const STORYBOARD_ACT_COUNT = 4;
const STOCK_API_TIMEOUT_MS = 10000;
const MAX_SCENE_IMAGE_BYTES = 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = PROCEDURAL_SCENE_COUNT * MAX_SCENE_IMAGE_BYTES;
const ANIMATION_CODE_LIMIT = 20_000;
const UNSAFE_ANIMATION_CODE = /\b(?:constructor|__proto__|prototype|globalThis|process|require|import|export|eval|Function|fetch|XMLHttpRequest|document|window|WebAssembly|Date|setTimeout|setInterval|queueMicrotask|Reflect|Proxy|console)\b|=>\s*\{|<\/?script/i;
const CALM_QUERIES = [
  'misty forest dawn',
  'gentle rain window',
  'cinematic night lights',
  'calm ocean waves',
  'soft mountain fog'
];
const PROMPT_STOP_WORDS = new Set([
  'action', 'animation', 'camera', 'character', 'cinematic', 'lighting', 'motion',
  'scene', 'style', 'subject', 'visual', 'with', 'from', 'into', 'over', 'under'
]);

export function validateCanvasAnimationCode(code) {
  if (typeof code !== 'string' || !code.trim() || code.length > ANIMATION_CODE_LIMIT ||
      UNSAFE_ANIMATION_CODE.test(code) ||
      /\b(?:while|do)\s*(?:\(|\{)/i.test(code) ||
      /\b(?:fillText|strokeText)\s*\(/i.test(code)) return false;
  const compact = code.replace(/\s+/g, '').toLowerCase();
  return !/ctx\.(?:fillrect|rect)\(0,0,(?:w|540(?:\.0+)?),(?:h|960(?:\.0+)?)\)/.test(compact);
}

function animationColors(act, index) {
  const palette = Array.isArray(act?.palette) ? act.palette : [];
  return [
    /^#[\da-f]{6}$/i.test(palette[0] || '') ? palette[0] : '#071019',
    /^#[\da-f]{6}$/i.test(palette[1] || '') ? palette[1] : ['#42D9FF', '#FFC857', '#F6F7F9'][index % 3],
    /^#[\da-f]{6}$/i.test(palette[2] || '') ? palette[2] : '#F6F7F9'
  ];
}

export function buildFallbackVectorCode(act = {}, index = 0) {
  const [background, accent, light] = animationColors(act, index);
  const words = `${act.spokenSegment || act.spokenWords || ''} ${act.visualAction || ''}`.toLocaleLowerCase();
  const neural = /\b(neural|network|brain|mind|thought|memory|दिमाग|मस्तिष्क|सोच)\b/u.test(words);
  const balance = /\b(balance|scale|weigh|choice|decision|संतुलन|तुलना|चुनाव)\b/u.test(words);
  const spotlight = /\b(spotlight|mask|hidden|secret|reveal|shadow|छिपा|रहस्य|मुखौटा)\b/u.test(words);
  const chess = /\b(chess|step|ladder|strategy|move|board|सीढ़ी|रणनीति|शतरंज)\b/u.test(words);
  const egoFall = /\b(ego|arrogance|pride|crown|fall|collapse|अहंकार|घमंड|मुकुट|पतन)\b/u.test(words);
  const templeLotus = /\b(temple|lotus|wisdom|peace|soul|कमल|मंदिर|शांति|ज्ञान)\b/u.test(words);
  if (neural) return `
ctx.save();ctx.translate(w/2,h*0.47);ctx.rotate(Math.sin(t*0.55)*0.035);
ctx.shadowColor='${accent}';ctx.shadowBlur=22;ctx.lineWidth=8;ctx.strokeStyle='${accent}';
ctx.beginPath();ctx.moveTo(-145,-105);ctx.lineTo(-38,-40);ctx.lineTo(105,-122);ctx.moveTo(-38,-40);ctx.lineTo(128,25);ctx.lineTo(10,125);ctx.moveTo(-145,-105);ctx.lineTo(-105,90);ctx.lineTo(10,125);ctx.stroke();
ctx.fillStyle='${background}';ctx.strokeStyle='${light}';ctx.lineWidth=7;
ctx.beginPath();ctx.arc(-145,-105,34,0,Math.PI*2);ctx.arc(-38,-40,42,0,Math.PI*2);ctx.arc(105,-122,37,0,Math.PI*2);ctx.arc(128,25,32,0,Math.PI*2);ctx.arc(10,125,39,0,Math.PI*2);ctx.arc(-105,90,31,0,Math.PI*2);ctx.fill();ctx.stroke();
ctx.restore();`;
  if (balance) return `
ctx.save();ctx.translate(w/2,h*0.48);ctx.rotate(Math.sin(t*0.8)*0.045);
ctx.lineWidth=12;ctx.strokeStyle='${light}';ctx.fillStyle='${accent}';ctx.shadowColor='${accent}';ctx.shadowBlur=20;
ctx.beginPath();ctx.moveTo(0,-170);ctx.lineTo(0,145);ctx.moveTo(-170,-105);ctx.lineTo(170,-105);ctx.moveTo(-135,-100);ctx.lineTo(-165,30);ctx.moveTo(135,-100);ctx.lineTo(165,30);ctx.stroke();
ctx.beginPath();ctx.moveTo(-220,35);ctx.quadraticCurveTo(-165,105,-110,35);ctx.closePath();ctx.moveTo(110,35);ctx.quadraticCurveTo(165,105,220,35);ctx.closePath();ctx.fill();ctx.stroke();
ctx.beginPath();ctx.moveTo(-67,160);ctx.lineTo(67,160);ctx.lineTo(0,35);ctx.closePath();ctx.fill();ctx.stroke();ctx.restore();`;
  if (spotlight) return `
ctx.save();ctx.translate(w/2,h*0.48);ctx.rotate(Math.sin(t*0.45)*0.025);
ctx.fillStyle='${accent}';ctx.globalAlpha=0.18;ctx.beginPath();ctx.moveTo(-30,-165);ctx.lineTo(195,155);ctx.lineTo(-195,155);ctx.closePath();ctx.fill();ctx.globalAlpha=1;
ctx.shadowColor='${accent}';ctx.shadowBlur=28;ctx.fillStyle='${background}';ctx.strokeStyle='${light}';ctx.lineWidth=9;
ctx.beginPath();ctx.ellipse(0,-10,115,145,0,0,Math.PI*2);ctx.fill();ctx.stroke();
ctx.beginPath();ctx.ellipse(-48,-24,24,17,0,0,Math.PI*2);ctx.ellipse(48,-24,24,17,0,0,Math.PI*2);ctx.fillStyle='${accent}';ctx.fill();
ctx.beginPath();ctx.arc(0,-177,45,0,Math.PI*2);ctx.fillStyle='${light}';ctx.fill();ctx.restore();`;
  if (chess) return `
ctx.save();ctx.translate(w/2,h*0.49);ctx.shadowColor='${accent}';ctx.shadowBlur=20;
ctx.fillStyle='${background}';ctx.strokeStyle='${light}';ctx.lineWidth=9;
ctx.beginPath();ctx.moveTo(-205,165);ctx.lineTo(-205,105);ctx.lineTo(-105,105);ctx.lineTo(-105,40);ctx.lineTo(-5,40);ctx.lineTo(-5,-25);ctx.lineTo(95,-25);ctx.lineTo(95,-90);ctx.lineTo(205,-90);ctx.lineTo(205,165);ctx.closePath();ctx.fill();ctx.stroke();
ctx.fillStyle='${accent}';ctx.beginPath();ctx.arc(116,-155,35,0,Math.PI*2);ctx.fill();ctx.fillRect(88,-122,56,30);ctx.fillRect(75,-92,82,19);
ctx.beginPath();ctx.moveTo(-195,183);ctx.lineTo(198,183);ctx.stroke();ctx.restore();`;
  if (egoFall) return `
ctx.save();ctx.translate(w/2,h*0.48);ctx.rotate(Math.sin(t*0.8)*0.035);ctx.shadowColor='${accent}';ctx.shadowBlur=24;ctx.lineWidth=10;
ctx.strokeStyle='${light}';ctx.fillStyle='${background}';ctx.beginPath();ctx.moveTo(-165,170);ctx.quadraticCurveTo(-150,5,-75,-5);ctx.quadraticCurveTo(0,-95,75,-5);ctx.quadraticCurveTo(150,5,165,170);ctx.closePath();ctx.fill();ctx.stroke();
ctx.fillStyle='${accent}';ctx.beginPath();ctx.moveTo(-105,-105);ctx.lineTo(-135,-208);ctx.lineTo(-30,-146);ctx.lineTo(0,-235);ctx.lineTo(37,-145);ctx.lineTo(138,-205);ctx.lineTo(105,-105);ctx.closePath();ctx.fill();ctx.stroke();
ctx.beginPath();ctx.moveTo(-190,190);ctx.lineTo(-98,80);ctx.lineTo(-25,150);ctx.lineTo(40,58);ctx.lineTo(190,190);ctx.stroke();ctx.restore();`;
  if (templeLotus) return `
ctx.save();ctx.translate(w/2,h*0.48);ctx.shadowColor='${accent}';ctx.shadowBlur=22;ctx.lineWidth=9;ctx.strokeStyle='${light}';ctx.fillStyle='${background}';
ctx.beginPath();ctx.moveTo(-195,166);ctx.lineTo(-195,-42);ctx.lineTo(-130,-42);ctx.lineTo(-130,-125);ctx.lineTo(-70,-125);ctx.lineTo(-70,-42);ctx.lineTo(70,-42);ctx.lineTo(70,-125);ctx.lineTo(130,-125);ctx.lineTo(130,-42);ctx.lineTo(195,-42);ctx.lineTo(195,166);ctx.closePath();ctx.fill();ctx.stroke();
ctx.strokeStyle='${accent}';ctx.lineWidth=12;ctx.beginPath();ctx.ellipse(0,128,112,38,0,Math.PI,Math.PI*2);ctx.moveTo(-112,128);ctx.quadraticCurveTo(-54,15,0,100);ctx.quadraticCurveTo(54,15,112,128);ctx.moveTo(-74,128);ctx.quadraticCurveTo(-32,40,0,100);ctx.quadraticCurveTo(32,40,74,128);ctx.stroke();ctx.restore();`;
  return `
ctx.save();ctx.translate(w/2,h*0.48);ctx.shadowColor='${accent}';ctx.shadowBlur=24;ctx.lineWidth=9;
ctx.fillStyle='${background}';ctx.strokeStyle='${accent}';
ctx.beginPath();ctx.ellipse(-95,-70,66,88,-0.16,0,Math.PI*2);ctx.fill();ctx.stroke();
ctx.beginPath();ctx.ellipse(95,-70,66,88,0.16,0,Math.PI*2);ctx.fill();ctx.stroke();
ctx.fillStyle='${accent}';ctx.beginPath();ctx.ellipse(-61,-76,9,13,0,0,Math.PI*2);ctx.ellipse(61,-76,9,13,0,0,Math.PI*2);ctx.fill();
ctx.fillStyle='${background}';ctx.strokeStyle='${light}';ctx.lineWidth=10;
ctx.beginPath();ctx.moveTo(-188,177);ctx.quadraticCurveTo(-160,35,-94,32);ctx.quadraticCurveTo(-32,35,-10,177);ctx.closePath();ctx.fill();ctx.stroke();
ctx.beginPath();ctx.moveTo(188,177);ctx.quadraticCurveTo(160,35,94,32);ctx.quadraticCurveTo(32,35,10,177);ctx.closePath();ctx.fill();ctx.stroke();
ctx.restore();`;
}

export function generateSceneAssets(scenePrompts, visualQueries = []) {
  if (!Array.isArray(scenePrompts) || scenePrompts.length !== PROCEDURAL_SCENE_COUNT) {
    throw new TypeError(`Exactly ${PROCEDURAL_SCENE_COUNT} scene prompts are required.`);
  }
  if (scenePrompts.some((prompt) => typeof prompt !== 'string' || !prompt.trim())) {
    throw new TypeError('Every procedural scene requires a non-empty prompt.');
  }
  if (!Array.isArray(visualQueries) || (visualQueries.length && visualQueries.length !== PROCEDURAL_SCENE_COUNT)) {
    throw new TypeError(`Visual queries must contain exactly ${PROCEDURAL_SCENE_COUNT} entries when provided.`);
  }
  if (visualQueries.some((query) => typeof query !== 'string' || !query.trim())) {
    throw new TypeError('Every visual query must be a non-empty string.');
  }
  const normalizedQueries = visualQueries.map((query) =>
    query.toLocaleLowerCase().replace(/[\p{P}\p{S}]/gu, ' ').trim().replace(/\s+/g, ' ')
  );
  if (new Set(normalizedQueries).size !== normalizedQueries.length) {
    throw new TypeError('Every scene must have a distinct visual query.');
  }
  return scenePrompts.map((prompt, index) => ({
    type: 'procedural',
    prompt: prompt.trim(),
    visualQuery: visualQueries[index]?.trim() || '',
    act: { spokenWords: prompt.trim(), visualAction: prompt.trim() },
    animationCode: buildFallbackVectorCode({ spokenWords: prompt }, index),
    index
  }));
}

export function createStoryboardSceneAssets(storyboard, animationCodes = []) {
  if (!Array.isArray(storyboard) || storyboard.length !== STORYBOARD_ACT_COUNT) {
    throw new TypeError(`Exactly ${STORYBOARD_ACT_COUNT} storyboard acts are required.`);
  }
  if (!Array.isArray(animationCodes) ||
      (animationCodes.length > 0 && animationCodes.length !== storyboard.length)) {
    throw new TypeError(`Canvas animation code must contain exactly ${storyboard.length} entries.`);
  }
  return storyboard.map((act, index) => {
    const spokenSegment = act?.spokenSegment || act?.spokenWords;
    if (!act || typeof spokenSegment !== 'string' || !spokenSegment.trim()) {
      throw new TypeError(`Storyboard act ${index + 1} needs its locked spoken segment.`);
    }
    const generatedCode = animationCodes[index];
    return {
      type: 'canvas',
      prompt: `${act.visualAction || spokenSegment}; camera: ${act.cameraMotion || 'steady'}`,
      visualQuery: '',
      act,
      animationCode: validateCanvasAnimationCode(generatedCode)
        ? generatedCode
        : buildFallbackVectorCode(act, index),
      index
    };
  });
}

function makeSearchQuery(asset, index) {
  if (asset.visualQuery) return asset.visualQuery;
  const prompt = asset.prompt.toLowerCase();
  const promptTerms = prompt.match(/[a-z]{3,}/g) || [];
  const specificTerms = promptTerms.filter((word) => !PROMPT_STOP_WORDS.has(word)).slice(0, 3);
  const moodTerms = /\b(water|ocean|river|rain|wave|lake)\b/.test(prompt)
    ? 'calm waves ocean mist'
    : /\b(night|city|light|neon)\b/.test(prompt)
      ? 'cinematic night lights rain'
      : /\b(forest|tree|nature|mountain|mist)\b/.test(prompt)
        ? 'misty forest nature dawn'
        : CALM_QUERIES[index % CALM_QUERIES.length];
  return [...specificTerms, moodTerms].join(' ');
}

function requestSignal(signal) {
  const timeout = AbortSignal.timeout(STOCK_API_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function allowedMediaUrl(rawUrl, provider) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const allowedHosts = provider === 'pexels'
    ? ['images.pexels.com']
    : ['pixabay.com', 'cdn.pixabay.com'];
  if (url.protocol !== 'https:' || !allowedHosts.includes(url.hostname) ||
      !/\.(?:jpe?g|png|webp)$/i.test(url.pathname)) return null;
  return url;
}

function choosePortraitPhoto(photos, provider, usedMedia = new Set()) {
  const eligible = photos.map((photo) => {
    const url = provider === 'pexels' ? photo.src?.portrait : photo.webformatURL;
    return {
      url,
      width: Number(photo.width || photo.webformatWidth),
      height: Number(photo.height || photo.webformatHeight),
      mediaId: `${provider}:${photo.id || url}`
    };
  }).filter((photo) =>
    photo.width >= 400 && photo.height >= 700 && photo.width < photo.height &&
    photo.width <= 1080 && photo.height <= 1920 &&
    allowedMediaUrl(photo.url, provider) &&
    !usedMedia.has(photo.mediaId) && !usedMedia.has(photo.url)
  );
  eligible.sort((left, right) =>
    Math.abs(left.width * left.height - 720 * 1280) -
    Math.abs(right.width * right.height - 720 * 1280)
  );
  const photo = eligible[0];
  return photo ? { ...photo, provider, size: 0 } : null;
}

async function searchPexels(asset, index, apiKey, signal, usedMedia) {
  const url = new URL('https://api.pexels.com/v1/search');
  url.search = new URLSearchParams({
    query: makeSearchQuery(asset, index),
    orientation: 'portrait',
    per_page: '5'
  });
  const response = await fetch(url, {
    headers: { Authorization: apiKey },
    redirect: 'error',
    signal: requestSignal(signal)
  });
  if (!response.ok) throw new Error(`Pexels API returned HTTP ${response.status}.`);
  const payload = await response.json();
  return choosePortraitPhoto(payload.photos || [], 'pexels', usedMedia);
}

async function searchPixabay(asset, index, apiKey, signal, usedMedia) {
  const url = new URL('https://pixabay.com/api/');
  url.search = new URLSearchParams({
    key: apiKey,
    q: makeSearchQuery(asset, index),
    image_type: 'photo',
    orientation: 'vertical',
    safesearch: 'true',
    per_page: '5'
  });
  const response = await fetch(url, { redirect: 'error', signal: requestSignal(signal) });
  if (!response.ok) throw new Error(`Pixabay API returned HTTP ${response.status}.`);
  const payload = await response.json();
  return choosePortraitPhoto(payload.hits || [], 'pixabay', usedMedia);
}

async function downloadSceneImage(photo, destination, signal) {
  const url = allowedMediaUrl(photo.url, photo.provider);
  if (!url) throw new Error(`The ${photo.provider} API returned an unsupported image URL.`);
  const response = await fetch(url, { redirect: 'error', signal: requestSignal(signal) });
  if (!response.ok) throw new Error(`${photo.provider} image returned HTTP ${response.status}.`);
  const contentType = String(response.headers.get('content-type') || '').split(';')[0].toLowerCase();
  if (contentType && !['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream'].includes(contentType)) {
    throw new Error(`${photo.provider} returned a non-image response.`);
  }
  const contentLength = Number(response.headers.get('content-length') || photo.size || 0);
  if (contentLength > MAX_SCENE_IMAGE_BYTES) throw new Error(`${photo.provider} image exceeds the per-image size limit.`);
  if (!response.body) throw new Error(`${photo.provider} returned an empty image response.`);

  let byteCount = 0;
  const sizeLimit = new Transform({
    transform(chunk, encoding, callback) {
      byteCount += chunk.length;
      if (byteCount > MAX_SCENE_IMAGE_BYTES) return callback(new Error('Scene image exceeds the per-image size limit.'));
      callback(null, chunk);
    }
  });
  try {
    await pipeline(Readable.fromWeb(response.body), sizeLimit, createWriteStream(destination, { flags: 'wx' }));
    return byteCount;
  } catch (error) {
    await fs.rm(destination, { force: true });
    throw error;
  }
}

export async function resolveStockSceneAssets(sceneAssets, jobDir, signal, excludedMediaIds = []) {
  const usedMedia = new Set(excludedMediaIds instanceof Set ? excludedMediaIds : excludedMediaIds);
  const providers = [];
  if (process.env.PEXELS_API_KEY) providers.push({
    name: 'pexels',
    search: (asset, index) => searchPexels(asset, index, process.env.PEXELS_API_KEY, signal, usedMedia)
  });
  if (process.env.PIXABAY_API_KEY) providers.push({
    name: 'pixabay',
    search: (asset, index) => searchPixabay(asset, index, process.env.PIXABAY_API_KEY, signal, usedMedia)
  });
  if (!providers.length) return sceneAssets;

  let totalBytes = 0;
  const downloadedPaths = [];
  const resolvedAssets = [];
  const disabledProviders = new Set();
  let lastImageAsset;
  let reuseAvailableFrame = false;
  try {
    for (let index = 0; index < sceneAssets.length; index += 1) {
      const asset = sceneAssets[index];
      let resolvedAsset = asset;
      for (const provider of providers) {
        if (disabledProviders.has(provider.name)) continue;
        try {
          const photo = await provider.search(asset, index);
          if (!photo) continue;
          const extension = path.extname(new URL(photo.url).pathname).toLowerCase();
          const imagePath = path.join(jobDir, `scene_image_${index}${extension}`);
          const byteCount = await downloadSceneImage(photo, imagePath, signal);
          if (totalBytes + byteCount > MAX_TOTAL_IMAGE_BYTES) {
            await fs.rm(imagePath, { force: true });
            console.warn('Skipping scene image because the per-job download limit was reached.');
            continue;
          }
          totalBytes += byteCount;
          downloadedPaths.push(imagePath);
          usedMedia.add(photo.mediaId);
          usedMedia.add(photo.url);
          resolvedAsset = {
            ...asset,
            type: 'image',
            path: imagePath,
            source: photo.provider,
            mediaId: photo.mediaId,
            mediaUrl: photo.url
          };
          break;
        } catch (error) {
          if (signal?.aborted) throw error;
          if (/HTTP 429\b/.test(error.message)) {
            disabledProviders.add(provider.name);
            reuseAvailableFrame = true;
          }
          console.warn(`Unable to retrieve ${provider.name} image for scene ${index}; using a local scene visual: ${error.message}`);
        }
      }
      if (resolvedAsset.type === 'procedural' && reuseAvailableFrame && lastImageAsset) {
        resolvedAsset = {
          ...lastImageAsset,
          ...asset,
          type: 'image',
          path: lastImageAsset.path,
          source: lastImageAsset.source,
          mediaId: lastImageAsset.mediaId,
          mediaUrl: lastImageAsset.mediaUrl,
          reusedFrame: true
        };
      }
      if (resolvedAsset.type === 'image' && !resolvedAsset.reusedFrame) lastImageAsset = resolvedAsset;
      resolvedAssets.push(resolvedAsset);
    }
    return resolvedAssets;
  } catch (error) {
    await Promise.all(downloadedPaths.map((filePath) => fs.rm(filePath, { force: true })));
    throw error;
  }
}
