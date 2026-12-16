import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test from 'node:test';
import { createHealthRouter } from './healthRoutes.js';

async function withServer(router, callback) {
  const app = express();
  app.use(router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await callback(`http://127.0.0.1:${server.address().port}/api/health`);
  } finally {
    server.close();
    await once(server, 'close');
  }
}

test('health includes the notification summary and deployed commit', async () => {
  const notifications = {
    alertCount: 1,
    channels: [{ errorMessage: 'invalid_grant: refresh token expired' }]
  };
  await withServer(createHealthRouter({
    isDatabaseConnected: () => true,
    getSummary: async () => notifications,
    commit: 'abc123'
  }), async (url) => {
    const response = await fetch(url);
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(payload.commit, 'abc123');
    assert.deepEqual(payload.notifications, notifications);
  });
});

test('health exposes the exact notification-summary failure and returns unavailable', async () => {
  await withServer(createHealthRouter({
    isDatabaseConnected: () => true,
    getSummary: async () => { throw new Error('YouTube upload failed: invalid_grant'); }
  }), async (url) => {
    const response = await fetch(url);
    const payload = await response.json();
    assert.equal(response.status, 503);
    assert.equal(payload.error, 'YouTube upload failed: invalid_grant');
  });
});
