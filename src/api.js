/**
 * The SportyBet JSON API.
 *
 * Everything this actor needs is served as plain JSON with no authentication,
 * which is why there is no browser anywhere in this actor. Two endpoints carry
 * the whole job:
 *
 *   factsCenter/pcUpcomingEvents  paginated index of every upcoming football
 *                                 event -- ids, teams, kickoff, tournament --
 *                                 which is what fixtures are resolved against.
 *   factsCenter/event             every market on one event, ~700 of them for
 *                                 a Premier League fixture.
 *
 * A third, factsCenter/pcEvents, returns one tournament's events but is a POST
 * that answers 403 to anything but the site's own client, so the index is
 * filtered by tournament on our side instead.
 */

import { gotScraping } from 'got-scraping';
import { logWarning, sleep } from './util.js';

export const API_BASE = 'https://www.sportybet.com/api/ng';
export const SITE_REFERER = 'https://www.sportybet.com/ng/sport/football';

const MAX_ATTEMPTS = 6;
// Counted apart from MAX_ATTEMPTS: a limit is SportyBet asking us to wait, not
// the request failing, and the run deadline bounds the waiting anyway.
const MAX_RATE_LIMIT_HITS = 15;
const RETRY_BASE_DELAY_MS = 600;
const RATE_LIMIT_BASE_DELAY_MS = 2000;
const RATE_LIMIT_MAX_DELAY_MS = 30000;
// SportyBet answers 200 with a bizCode envelope rather than an HTTP error, so
// success is a bizCode check, not a status check.
const BIZ_CODE_OK = 10000;

// Workers waiting out a pause all wake at the same instant.
const MIN_REQUEST_INTERVAL_MS = 200;
// A pause alone does not help: resuming at the pace that tripped the limit
// trips it again within seconds. Each episode doubles the spacing, and
// successes slowly earn it back.
const MAX_REQUEST_INTERVAL_MS = 4000;
const INTERVAL_RECOVERY = 0.95;

// Module-level, so every worker in the run reads the same values. SportyBet
// extends a block for any request made while limited, not only for the one
// that was refused.
let pausedUntil = 0;
let rateLimitStreak = 0;
let nextStartAt = 0;
let requestInterval = MIN_REQUEST_INTERVAL_MS;

export function resetThrottle() {
  pausedUntil = 0;
  rateLimitStreak = 0;
  nextStartAt = 0;
  requestInterval = MIN_REQUEST_INTERVAL_MS;
}

export class SportyBetApiError extends Error {
  constructor(message, { statusCode, bizCode, path, rateLimited = false } = {}) {
    super(message);
    this.name = 'SportyBetApiError';
    this.statusCode = statusCode;
    this.bizCode = bizCode;
    this.path = path;
    this.rateLimited = rateLimited;
  }
}

function isRetryableStatus(statusCode) {
  return statusCode === 0 || statusCode === 408 || statusCode === 429 || statusCode >= 500;
}

// The limit arrives as HTTP 200 with a bizCode whose only stable marker is its
// message ("Rate limit exceeded. Please try again later.").
export function isRateLimited(statusCode, message) {
  return statusCode === 429 || /rate limit|too many requests/i.test(String(message ?? ''));
}

export function rateLimitDelayMs(hit, random = Math.random) {
  const delay = Math.min(RATE_LIMIT_BASE_DELAY_MS * 2 ** hit, RATE_LIMIT_MAX_DELAY_MS);
  return Math.round(delay * (1 + random()));
}

// Apify proxies pin a session id to one IP (datacenter for 26 hours), so a
// retry only reaches a fresh IP under a new session id. Residential peers drop
// mid-handshake often enough that every failed attempt needs a new one.
function proxySessionId(sessionId, rotation) {
  if (!sessionId) return undefined;
  // Apify proxy session ids must match /^[\w.~]+$/, so hyphens and colons --
  // both of which appear in Sportradar ids -- have to go.
  const base = `sb_${String(sessionId).replace(/[^\w.~]/g, '')}`;
  return rotation ? `${base}_r${rotation}` : base;
}

/**
 * GET one API path and return its `data` payload.
 *
 * `sessionId` pins a proxy session so the requests making up one logical unit
 * of work (a fixture's index lookup and its odds fetch) leave from the same IP,
 * which is what a rate limiter expects to see.
 *
 * `deadline` is epoch millis; no retry wait may end past it.
 */
export async function apiGet(path, options = {}) {
  const {
    proxyConfiguration, sessionId, log, timeoutMs = 30000, deadline = null,
    request = gotScraping, wait = sleep,
  } = options;
  const url = `${API_BASE}/${path}${path.includes('?') ? '&' : '?'}_t=${Date.now()}`;

  let lastError = null;
  let rateLimitHits = 0;
  let failures = 0;

  for (;;) {
    const pause = pausedUntil - Date.now();
    if (pause > 0) {
      if (deadline !== null && pausedUntil > deadline) {
        lastError ??= new SportyBetApiError(`Rate limited past the run deadline: ${path}`, { path, rateLimited: true });
        break;
      }
      await wait(pause);
    }

    const slot = Math.max(Date.now(), nextStartAt);
    nextStartAt = slot + requestInterval;
    if (slot > Date.now()) await wait(slot - Date.now());

    const proxySession = proxySessionId(sessionId, rateLimitHits + failures);
    const proxyUrl = proxyConfiguration?.newUrl
      ? await proxyConfiguration.newUrl(proxySession)
      : undefined;

    try {
      const response = await request({
        url,
        proxyUrl,
        responseType: 'text',
        timeout: { request: timeoutMs },
        throwHttpErrors: false,
        retry: { limit: 0 },
        headers: {
          accept: '*/*',
          'accept-language': 'en-US,en;q=0.9',
          referer: SITE_REFERER,
        },
      });

      const statusCode = typeof response === 'string' ? 200 : response.statusCode;
      const body = typeof response === 'string' ? response : response.body;

      if (isRetryableStatus(statusCode)) {
        lastError = new SportyBetApiError(`HTTP ${statusCode}`, {
          statusCode, path, rateLimited: isRateLimited(statusCode),
        });
      } else if (statusCode >= 400) {
        // A 4xx that is not rate limiting is a bad request, and repeating it
        // will not fix it.
        throw new SportyBetApiError(`HTTP ${statusCode} for ${path}`, { statusCode, path });
      } else {
        let payload;
        try {
          payload = JSON.parse(body);
        } catch {
          // Almost always an interstitial or block page rather than JSON.
          lastError = new SportyBetApiError('Response was not JSON', { statusCode, path });
          payload = null;
        }

        if (payload) {
          if (Number(payload.bizCode) !== BIZ_CODE_OK) {
            const reason = payload.message || payload.innerMsg || payload.bizCode;
            const rejection = new SportyBetApiError(
              `SportyBet rejected ${path}: ${reason}`,
              { statusCode, bizCode: payload.bizCode, path, rateLimited: isRateLimited(statusCode, reason) },
            );
            if (!rejection.rateLimited) throw rejection;
            lastError = rejection;
          } else {
            rateLimitStreak = 0;
            requestInterval = Math.max(MIN_REQUEST_INTERVAL_MS, requestInterval * INTERVAL_RECOVERY);
            return payload.data;
          }
        }
      }
    } catch (error) {
      if (error instanceof SportyBetApiError && error.bizCode !== undefined) throw error;
      if (error instanceof SportyBetApiError && error.statusCode >= 400 && !isRetryableStatus(error.statusCode)) {
        throw error;
      }
      lastError = error;
    }

    if (lastError?.rateLimited) {
      rateLimitHits += 1;
      if (rateLimitHits > MAX_RATE_LIMIT_HITS) break;
      // Requests already in flight when the limit hit come back limited too, so
      // an existing pause means this one belongs to the same episode. The
      // deadline is checked against the pause at the top of the loop.
      if (pausedUntil <= Date.now()) {
        pausedUntil = Date.now() + rateLimitDelayMs(rateLimitStreak);
        rateLimitStreak += 1;
        requestInterval = Math.min(requestInterval * 2, MAX_REQUEST_INTERVAL_MS);
      }
    } else {
      failures += 1;
      if (failures >= MAX_ATTEMPTS) break;
      const delay = RETRY_BASE_DELAY_MS * failures;
      if (deadline !== null && Date.now() + delay > deadline) break;
      await wait(delay);
    }
  }

  logWarning(log, `SportyBet request gave up`, {
    path, message: lastError?.message, rateLimited: Boolean(lastError?.rateLimited),
  });
  throw lastError ?? new SportyBetApiError(`Could not fetch ${path}`, { path });
}

/**
 * One page of the upcoming-events index.
 *
 * `marketId=1` asks for the 1X2 market only. The index is used to find events,
 * not to price them, and requesting a single market keeps each page around
 * 120 KB instead of several megabytes.
 *
 * `option=2` is the whole list; `option=1` is the site's highlights view, which
 * returns at most **ten events per tournament** however large the page size --
 * `pageSize` and `pageNum` page tournaments, not events, so there is no way to
 * ask for the eleventh. On a full slate that silently dropped 239 of 1,315
 * events, always the ones furthest out: every competition ended at ten and the
 * later matchdays were simply absent. Fixtures in that hole were reported as
 * not offered by the bookmaker, which is why this parameter is worth a comment
 * this long.
 */
export async function fetchUpcomingPage({ sportId, pageNum, pageSize = 100 }, options = {}) {
  const query = new URLSearchParams({
    sportId,
    marketId: '1',
    pageSize: String(pageSize),
    pageNum: String(pageNum),
    option: '2',
  });
  return apiGet(`factsCenter/pcUpcomingEvents?${query}`, options);
}

/** Every market on one event, addressed by its `sr:match:N` id. */
export async function fetchEvent(eventId, options = {}) {
  const query = new URLSearchParams({ eventId, productId: '3' });
  return apiGet(`factsCenter/event?${query}`, { sessionId: eventId, ...options });
}
