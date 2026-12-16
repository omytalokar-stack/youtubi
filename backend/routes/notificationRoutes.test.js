import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test from 'node:test';
import { buildNotificationsSummary } from '../services/notificationsService.js';
import { createNotificationRouter } from './notificationRoutes.js';

const now = new Date('2026-12-07T06:10:00.000Z');
const channelId = `UC${'a'.repeat(22)}`;

test('summarizes queued YouTube quota errors with channel, IST timestamp, and retry count', () => {
  const summary = buildNotificationsSummary({
    now,
    youtubeChannels: [{ channelId, channelTitle: 'Chanakya Niti Marg' }],
    profiles: [{
      channelId,
      channelTitle: 'Chanakya Niti Marg',
      autoPublishEnabled: true,
      publishTimeIst: '01:00',
      lastAutoPublishedDateIst: '2026-12-06',
      updatedAt: now,
      automation: {
        lastRun: {
          status: 'queued',
          source: 'scheduled',
          mode: 'auto-upload',
          scheduledDateIst: '2026-12-07',
          scheduledTimeIst: '01:00',
          retryCount: 17,
          reason: 'Quota exceeded for quota metric Search Queries per day',
          startedAt: new Date('2026-12-06T19:30:00.000Z'),
          nextAttemptAt: new Date('2026-12-07T06:40:00.000Z')
        }
      }
    }],
    youtubeVideos: [{ _id: channelId, publishedAt: new Date('2026-12-06T16:30:00.000Z') }]
  });

  assert.equal(summary.alertCount, 1);
  assert.deepEqual(summary.overallSummary.length, 2);
  assert.equal(summary.channels[0].status, 'warning');
  assert.equal(summary.channels[0].slotStatus, 'retrying');
  assert.equal(summary.channels[0].retryCount, 17);
  assert.equal(summary.channels[0].errorMessage, 'Quota exceeded for quota metric Search Queries per day');
  assert.equal(summary.recentErrors[0].errorMessage, 'Quota exceeded for quota metric Search Queries per day');
  assert.match(summary.channels[0].message, /Chanakya Niti Marg.*Retry 17.*daily Search API quota khatam/);
  assert.doesNotMatch(summary.channels[0].message, /Search Queries per day/);
});

test('marks an overdue YouTube slot missed and translates Instagram OAuth failures', () => {
  const instagramId = 'instagram-account-1';
  const summary = buildNotificationsSummary({
    now,
    youtubeChannels: [{ channelId, channelTitle: 'Scheduled Channel' }],
    profiles: [{
      channelId,
      autoPublishEnabled: true,
      publishTimeIst: '09:00',
      lastAutoPublishedDateIst: '2026-12-06',
      automation: { lastRun: { status: 'completed', source: 'scheduled', mode: 'auto-upload', scheduledDateIst: '2026-12-06' } }
    }],
    instagramAccounts: [{
      _id: instagramId,
      instagramAccountId: 'ig-123',
      username: 'creator',
      enabled: true,
      scheduleTimesIst: ['09:00'],
      lastScheduledDateIst: '2026-12-07',
      lastScheduledTimeIst: '09:00'
    }],
    instagramReels: [{
      _id: instagramId,
      status: 'failed',
      error: 'OAuth access token expired',
      updatedAt: new Date('2026-12-07T04:00:00.000Z')
    }]
  });

  assert.equal(summary.channels[0].slotStatus, 'missed');
  assert.equal(summary.channels[0].status, 'error');
  assert.equal(summary.channels[1].platform, 'instagram');
  assert.match(summary.channels[1].message, /@creator.*Retry 0.*Instagram connection expire hui/);
  assert.equal(summary.recentErrors.length, 2);
});

test('translates Gemini, OAuth, and render failures without exposing provider details', () => {
  const cases = [
    ['Gemini request failed with status 503: Service Unavailable', /Gemini abhi busy/],
    ['Gemini request failed with status 400: FAILED_PRECONDITION', /Gemini API key ya project configuration/],
    ['FFmpeg exceeded the render timeout', /Video render timeout hua/],
    ['invalid_grant: refresh token expired', /YouTube connection expire hui/]
  ];

  for (const [reason, expectedMessage] of cases) {
    const summary = buildNotificationsSummary({
      now,
      youtubeChannels: [{ channelId, channelTitle: 'Failure Test' }],
      profiles: [{
        channelId,
        autoPublishEnabled: true,
        publishTimeIst: '01:00',
        updatedAt: now,
        automation: {
          lastRun: {
            status: 'failed',
            source: 'scheduled',
            mode: 'auto-upload',
            scheduledDateIst: '2026-12-07',
            finishedAt: now,
            retryCount: 3,
            reason
          }
        }
      }]
    });

    assert.match(summary.channels[0].message, /Failure Test.*Retry 3/);
    assert.match(summary.channels[0].message, expectedMessage);
    assert.doesNotMatch(summary.channels[0].message, /FAILED_PRECONDITION|invalid_grant|FFmpeg exceeded/);
  }
});

test('expires unresolved notification details at 24 hours but keeps channel history', () => {
  const lastUploadAt = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
  const summary = buildNotificationsSummary({
    now,
    youtubeChannels: [{ channelId, channelTitle: 'Old Alert Channel' }],
    profiles: [{
      channelId,
      autoPublishEnabled: true,
      publishTimeIst: '01:00',
      automation: {
        lastRun: {
          status: 'failed',
          source: 'scheduled',
          mode: 'auto-upload',
          scheduledDateIst: '2026-12-05',
          finishedAt: new Date(now.getTime() - 24 * 60 * 60 * 1000),
          retryCount: 6,
          reason: 'Quota exceeded'
        }
      }
    }],
    youtubeVideos: [{ _id: channelId, publishedAt: lastUploadAt }]
  });

  assert.equal(summary.alertCount, 0);
  assert.equal(summary.recentErrors.length, 0);
  assert.equal(summary.channels[0].status, 'expired');
  assert.equal(summary.channels[0].publishStatus, 'no recent alert');
  assert.equal(summary.channels[0].message, '');
  assert.equal(summary.channels[0].timestamp, null);
  assert.equal(summary.channels[0].retryCount, 0);
  assert.equal(summary.channels[0].alertId, null);
  assert.equal(summary.channels[0].lastUploadAt, lastUploadAt.toISOString());
  assert.match(summary.overallSummary[0], /24 ghante/);
});

test('serves the no-store notification summary endpoint', async () => {
  const expected = {
    generatedAt: now.toISOString(),
    overallSummary: ['line one', 'line two'],
    alertCount: 0,
    channels: [],
    recentErrors: []
  };
  const app = express();
  app.use('/api/notifications', createNotificationRouter({
    getSummary: async () => expected
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/notifications/summary`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), expected);
  } finally {
    server.close();
    await once(server, 'close');
  }
});
