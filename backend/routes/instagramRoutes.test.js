import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test from 'node:test';
import InstagramAccount from '../models/InstagramAccount.js';
import instagramRoutes from './instagramRoutes.js';

test('protects Instagram OMES with a frontend-scoped HttpOnly session', async (t) => {
  const originals = {
    cronSecret: process.env.CRON_SECRET,
    frontendOrigin: process.env.FRONTEND_ORIGIN,
    find: InstagramAccount.find
  };
  process.env.CRON_SECRET = 'test-instagram-omes-secret';
  process.env.FRONTEND_ORIGIN = 'http://127.0.0.1:5173';
  InstagramAccount.find = () => ({
    sort() { return this; },
    lean: async () => []
  });
  t.after(() => {
    if (originals.cronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originals.cronSecret;
    if (originals.frontendOrigin === undefined) delete process.env.FRONTEND_ORIGIN;
    else process.env.FRONTEND_ORIGIN = originals.frontendOrigin;
    InstagramAccount.find = originals.find;
  });

  const app = express();
  app.use(express.json());
  app.use('/api/instagram', instagramRoutes);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/instagram`;
  const origin = 'http://127.0.0.1:5173';

  const locked = await fetch(`${baseUrl}/accounts`);
  assert.equal(locked.status, 401);

  const wrongSecret = await fetch(`${baseUrl}/session`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ secret: 'wrong-secret' })
  });
  assert.equal(wrongSecret.status, 401);

  const unlocked = await fetch(`${baseUrl}/session`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ secret: 'test-instagram-omes-secret' })
  });
  assert.equal(unlocked.status, 200);
  const cookie = unlocked.headers.get('set-cookie');
  assert.match(cookie, /Path=\/api\/instagram/);
  assert.match(cookie, /HttpOnly/);

  const accounts = await fetch(`${baseUrl}/accounts`, {
    headers: { origin, cookie: cookie.split(';')[0] }
  });
  assert.equal(accounts.status, 200);
  assert.deepEqual((await accounts.json()).accounts, []);

  const lockedAgain = await fetch(`${baseUrl}/session`, { method: 'DELETE' });
  assert.equal(lockedAgain.status, 204);
  assert.match(lockedAgain.headers.get('set-cookie'), /Max-Age=0/);
});
