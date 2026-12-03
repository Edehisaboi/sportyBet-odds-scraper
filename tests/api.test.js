import assert from 'node:assert/strict';
import test from 'node:test';

import { apiGet, isRateLimited, rateLimitDelayMs } from '../src/api.js';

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

// Earlier tests leave the shared pause set, so this one may give up before its
// first request; either way it must not keep retrying.
test('retrying stops at the deadline and surfaces the rate limit', async () => {
  const { calls, request } = scripted([RATE_LIMITED]);

  await assert.rejects(
    apiGet('factsCenter/event?eventId=sr:match:3', {
      request, wait: noWait, deadline: Date.now() + 500,
    }),
    (error) => error.rateLimited === true,
  );
  assert.ok(calls.length <= 1);
});
