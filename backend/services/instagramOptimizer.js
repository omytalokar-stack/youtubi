import { createGeminiClient, GEMINI_TEXT_MODELS, withGeminiModels } from './geminiApiKeys.js';

const MIN_HASHTAGS = 5;
const MAX_HASHTAGS = 8;

function parseJson(text) {
  const cleaned = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JSON.parse(cleaned);
}

export function normalizeInstagramPackage(result, account) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('Gemini returned an invalid Instagram algorithm package.');
  }
  const hook = String(result.hook || '').replace(/\s+/g, ' ').trim();
  let captionBody = String(result.caption || '').trim()
    .replace(/(^|\s)#[\p{L}\p{N}_]+/gu, '$1').trim();
  const hashtags = Array.isArray(result.hashtags)
    ? [...new Set(result.hashtags.map((tag) => String(tag).trim().replace(/^#/, '').replace(/\s+/g, ''))
      .filter((tag) => /^[\p{L}\p{N}_]+$/u.test(tag)))].slice(0, MAX_HASHTAGS)
    : [];
  const altText = String(result.altText || '').trim();
  const firstComment = String(result.firstComment || '').trim();
  const bestPostingWindow = String(result.bestPostingWindow || '').trim();

  if (!hook || [...hook].length > 125 || hook.includes('\n')) {
    throw new Error('Instagram hook must be one line and no longer than 125 characters.');
  }
  if (!captionBody) throw new Error('Instagram caption cannot be empty.');
  if (hashtags.length < MIN_HASHTAGS || hashtags.length > MAX_HASHTAGS) {
    throw new Error(`Instagram package must contain ${MIN_HASHTAGS}-${MAX_HASHTAGS} relevant hashtags.`);
  }
  if (!altText || !firstComment || !bestPostingWindow) {
    throw new Error('Instagram package is missing alt text, first-comment CTA, or posting window.');
  }

  const footer = String(account.fixedFooter || '').trim();
  if (footer && captionBody.endsWith(footer)) {
    captionBody = captionBody.slice(0, -footer.length).trim();
  }
  const caption = [hook, captionBody, hashtags.map((tag) => `#${tag}`).join(' '), footer]
    .filter(Boolean).join('\n\n');
  return { hook, caption, hashtags, altText, firstComment, bestPostingWindow };
}

export function buildInstagramPrompt({ filename, account, videoMetadata = {} }) {
  return `Create an Instagram Reels publishing package for a professional account.
Use the video filename as a clue only; do not claim to have watched the video or invent visual facts.
Filename: ${filename}
Staged video metadata: ${JSON.stringify(videoMetadata)}
Account niche: ${account.niche || 'not set'}
Language: ${account.language || 'Hindi'}
Caption voice/style: ${account.toneAndStyle || 'clear, human and audience-focused'}
Account core hashtags to consider: ${(account.coreHashtags || []).join(', ') || 'none'}

Return ONLY JSON with hook, caption, hashtags, altText, firstComment, bestPostingWindow.
Requirements:
- hook is a compelling, truthful one-line scroll-stop opener of at most 125 Unicode characters.
- caption is scannable, concise, and written in the account's requested language/style. Do not repeat the hook. Do not include hashtags or fixed footer in caption; these are appended separately.
- hashtags contains exactly 5 to 8 distinct high-intent niche tags, without # characters and without generic/spam tags.
- altText is a concise, accurate accessibility description. When the filename gives no visual evidence, keep it general and avoid invented details.
- firstComment is one natural CTA, not engagement bait.
- bestPostingWindow is a practical suggested IST posting window, not a performance guarantee.
- Never promise reach, virality, or a particular result.`;
}

export async function generateInstagramPackage({ filename, account, videoMetadata, generateText } = {}) {
  const prompt = buildInstagramPrompt({ filename, account, videoMetadata });
  const response = generateText
    ? await generateText(prompt)
    : await withGeminiModels(GEMINI_TEXT_MODELS, async (apiKey, model) => {
      const ai = createGeminiClient(apiKey);
      const generated = await ai.models.generateContent({
        model,
        contents: prompt,
        config: { responseMimeType: 'application/json', temperature: 0.7 }
      });
      return generated.text || '';
    });

  let parsed;
  try {
    parsed = typeof response === 'string' ? parseJson(response) : response;
  } catch {
    throw new Error('Gemini returned invalid JSON for the Instagram algorithm package.');
  }
  return normalizeInstagramPackage(parsed, account);
}
