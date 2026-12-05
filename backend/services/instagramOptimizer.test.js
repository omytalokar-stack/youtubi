import assert from 'node:assert/strict';
import test from 'node:test';
import { generateInstagramPackage, normalizeInstagramPackage } from './instagramOptimizer.js';

const account = {
  niche: 'Indian devotional stories',
  language: 'Hinglish',
  toneAndStyle: 'Warm, concise and respectful',
  fixedFooter: 'Jai Maa Bhavani! Har Har Mahadev!',
  coreHashtags: ['bhakti', 'indiantradition']
};
const validResponse = {
  hook: 'Ek purani kahani ka yeh sandesh aaj bhi yaad rakhein',
  caption: 'Chhoti si kahani, gehra sa arth.\nApni parampara se jude rahein.',
  hashtags: ['bhakti', 'devotionalstories', 'indiantradition', 'hinduculture', 'spirituality', 'sanatan'],
  altText: 'A devotional story is introduced in a short vertical video.',
  firstComment: 'Aapko is kahani ka kaunsa hissa sabse meaningful laga?',
  bestPostingWindow: 'Suggested test window: 7:00–9:00 PM IST'
};

test('builds a concise Instagram package and appends the locked footer', async () => {
  let prompt = '';
  const result = await generateInstagramPackage({
    filename: 'temple-story-reel.mp4',
    account,
    generateText: async (value) => {
      prompt = value;
      return JSON.stringify(validResponse);
    }
  });

  assert.match(prompt, /Instagram Reels/);
  assert.match(prompt, /Indian devotional stories/);
  assert.match(result.hook, /^Ek purani/);
  assert.ok([...result.hook].length <= 125);
  assert.equal(result.hashtags.length, 6);
  assert.match(result.caption, /#bhakti #devotionalstories/);
  assert.ok(result.caption.endsWith(account.fixedFooter));
  assert.ok(result.altText);
  assert.ok(result.firstComment);
  assert.ok(result.bestPostingWindow);
});

test('rejects invalid hooks and hashtag quantities instead of emitting a malformed package', () => {
  assert.throws(() => normalizeInstagramPackage({
    ...validResponse, hook: 'x'.repeat(126)
  }, account), /125/);
  assert.throws(() => normalizeInstagramPackage({
    ...validResponse, hashtags: ['onlyone']
  }, account), /5-8/);
});
