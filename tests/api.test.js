import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';

import { apiGet, isRateLimited, rateLimitDelayMs, resetThrottle } from '../src/api.js';

beforeEach(resetThrottle);

const RATE_LIMITED = JSON.stringify({
  bizCode: 19000,
  message: 'Rate limit exceeded. Please try again later. Constantly refreshing will result in a longer timeout.',
});
const OK = JSON.stringify({ bizCode: 10000, data: { ok: true } });

function scripted(bodies) {
  const calls = [];
  return {
    calls,
    request: async ({ proxyUrl }) => {
      calls.push(proxyUrl);
      return { statusCode: 200, body: bodies[Math.min(calls.length - 1, bodies.length - 1)] };
    },
  };
}

const proxyConfiguration = { newUrl: async (session) => `http://${session}@proxy` };
const noWait = async () => {};

test('rate limiting is recognised from the bizCode message and from HTTP 429', () => {
  assert.equal(isRateLimited(200, 'Rate limit exceeded. Please try again later.'), true);
  assert.equal(isRateLimited(429, ''), true);
  assert.equal(isRateLimited(200, 'Event not found'), false);
});

test('rate-limit backoff doubles, is jittered within [delay, 2*delay], and is capped', () => {
  assert.equal(rateLimitDelayMs(0, () => 0), 2000);
  assert.equal(rateLimitDelayMs(1, () => 0.999999), 8000);
  assert.equal(rateLimitDelayMs(10, () => 0), 30000);
});

test('a rate-limited request is retried on a fresh proxy session until it succeeds', async () => {
  const { calls, request } = scripted([RATE_LIMITED, RATE_LIMITED, OK]);

  const data = await apiGet('factsCenter/event?eventId=sr:match:1', {
    sessionId: 'sr:match:1', proxyConfiguration, request, wait: noWait,
  });

  assert.deepEqual(data, { ok: true });
  assert.deepEqual(calls, [
    'http://sb_srmatch1@proxy',
    'http://sb_srmatch1_r1@proxy',
    'http://sb_srmatch1_r2@proxy',
  ]);
});

test('a non-rate-limit rejection is not retried', async () => {
  const { calls, request } = scripted([JSON.stringify({ bizCode: 4004, message: 'Event not found' })]);

  await assert.rejects(
    apiGet('factsCenter/event?eventId=sr:match:2', { request, wait: noWait }),
    /Event not found/,
  );
  assert.equal(calls.length, 1);
});

test('concurrent requests limited in one burst back off once, not once each', async () => {
  const waits = [];
  const wait = async (ms) => { waits.push(ms); };
  const first = scripted([RATE_LIMITED, OK]);
  const second = scripted([RATE_LIMITED, OK]);

  await Promise.all([
    apiGet('factsCenter/event?eventId=sr:match:4', { request: first.request, wait }),
    apiGet('factsCenter/event?eventId=sr:match:5', { request: second.request, wait }),
  ]);

  // The shortest backoff band is [2000, 4000); a second bump would reach [4000, 8000).
  assert.ok(waits.length > 0);
  assert.ok(Math.max(...waits) < 4000, `waits ${waits}`);
});

test('retrying stops at the deadline and surfaces the rate limit', async () => {
  const { calls, request } = scripted([RATE_LIMITED]);

  await assert.rejects(
    apiGet('factsCenter/event?eventId=sr:match:3', {
      request, wait: noWait, deadline: Date.now() + 500,
    }),
    (error) => error.rateLimited === true,
  );
  assert.equal(calls.length, 1);
});

test('rate limits have their own budget, beyond the general attempt limit', async () => {
  const { calls, request } = scripted([...Array(8).fill(RATE_LIMITED), OK]);

  const data = await apiGet('factsCenter/event?eventId=sr:match:6', { request, wait: noWait });

  assert.deepEqual(data, { ok: true });
  assert.equal(calls.length, 9);
});

test('a rate-limit episode widens the spacing between later requests', async () => {
  const waits = [];
  const wait = async (ms) => { waits.push(ms); };

  await apiGet('factsCenter/event?eventId=sr:match:7', { request: scripted([RATE_LIMITED, OK]).request, wait });
  await apiGet('factsCenter/event?eventId=sr:match:8', { request: scripted([OK]).request, wait });

  // Unthrottled spacing is 200ms; one episode doubles it to 400ms.
  assert.ok(waits.at(-1) > 300, `waits ${waits}`);
});

test('a network failure retries on a fresh proxy session', async () => {
  const calls = [];
  const request = async ({ proxyUrl }) => {
    calls.push(proxyUrl);
    if (calls.length === 1) throw new Error('Client network socket disconnected before secure TLS connection was established');
    return { statusCode: 200, body: OK };
  };

  const data = await apiGet('factsCenter/event?eventId=sr:match:9', {
    sessionId: 'sr:match:9', proxyConfiguration, request, wait: noWait,
  });

  assert.deepEqual(data, { ok: true });
  assert.deepEqual(calls, ['http://sb_srmatch9@proxy', 'http://sb_srmatch9_r1@proxy']);
});
