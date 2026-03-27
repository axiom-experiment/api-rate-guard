/**
 * api-rate-guard
 * Zero-dependency in-memory rate limiter middleware for Express.
 * Implements sliding window counter algorithm.
 *
 * @author axiom-experiment
 * @license MIT
 */

'use strict';

/**
 * In-memory store using sliding window counter algorithm.
 * Tracks (previousCount, currentCount, windowStart) per key.
 */
class MemoryStore {
  constructor() {
    /** @type {Map<string, {prev: number, curr: number, windowStart: number}>} */
    this.hits = new Map();
    this.cleanupInterval = null;
  }

  /**
   * Start periodic cleanup of expired entries (every 5 minutes).
   * Prevents unbounded memory growth.
   */
  startCleanup(windowMs) {
    if (this.cleanupInterval) return;
    this.cleanupInterval = setInterval(() => {
      const now = Date.now();
      for (const [key, entry] of this.hits.entries()) {
        // Entry is expired if two full windows have elapsed
        if (now - entry.windowStart > windowMs * 2) {
          this.hits.delete(key);
        }
      }
    }, Math.max(windowMs, 60_000)).unref();
  }

  /**
   * Increment hit count for key, return sliding window estimate.
   * @param {string} key
   * @param {number} windowMs
   * @returns {{ count: number, resetTime: number }}
   */
  increment(key, windowMs) {
    const now = Date.now();
    let entry = this.hits.get(key);

    if (!entry) {
      entry = { prev: 0, curr: 0, windowStart: now };
      this.hits.set(key, entry);
    }

    // Check if current window has expired
    const elapsed = now - entry.windowStart;
    if (elapsed >= windowMs) {
      // Roll windows
      if (elapsed >= windowMs * 2) {
        // Both windows expired
        entry.prev = 0;
      } else {
        // Slide: current becomes previous
        entry.prev = entry.curr;
      }
      entry.curr = 0;
      entry.windowStart = now;
    }

    entry.curr++;

    // Sliding window estimate:
    // Weight previous window by how far we are through current window
    const elapsedInWindow = now - entry.windowStart;
    const prevWeight = 1 - elapsedInWindow / windowMs;
    const estimate = Math.round(entry.prev * prevWeight + entry.curr);

    const resetTime = entry.windowStart + windowMs;

    return { count: estimate, resetTime };
  }

  /**
   * Reset hit count for a key (e.g. on successful auth).
   * @param {string} key
   */
  reset(key) {
    this.hits.delete(key);
  }

  /**
   * Get current hit count for a key without incrementing.
   * @param {string} key
   * @param {number} windowMs
   * @returns {number}
   */
  getCount(key, windowMs) {
    const entry = this.hits.get(key);
    if (!entry) return 0;

    const now = Date.now();
    const elapsed = now - entry.windowStart;
    if (elapsed >= windowMs * 2) return 0;
    if (elapsed >= windowMs) return entry.curr;

    const prevWeight = 1 - elapsed / windowMs;
    return Math.round(entry.prev * prevWeight + entry.curr);
  }

  /**
   * Cleanup resources.
   */
  destroy() {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
    this.hits.clear();
  }
}

/**
 * Create a rate limiter middleware for Express.
 *
 * @param {object} options
 * @param {number}   [options.windowMs=60000]          - Time window in milliseconds
 * @param {number}   [options.max=60]                  - Max requests per window
 * @param {string}   [options.message='Too Many Requests'] - Error message string
 * @param {number}   [options.statusCode=429]           - HTTP status for blocked requests
 * @param {boolean}  [options.standardHeaders=true]     - Send RateLimit-* headers (draft-7)
 * @param {boolean}  [options.legacyHeaders=false]      - Send X-RateLimit-* headers
 * @param {boolean}  [options.skipSuccessfulRequests=false] - Don't count 2xx responses
 * @param {boolean}  [options.skipFailedRequests=false] - Don't count 4xx/5xx responses
 * @param {function} [options.keyGenerator]             - fn(req) => string key
 * @param {function} [options.skip]                     - fn(req, res) => bool — skip limiting
 * @param {function} [options.handler]                  - Custom handler fn(req, res, next, options)
 * @param {object}   [options.store]                    - Custom store (must implement increment/reset)
 * @returns {function} Express middleware
 */
function rateGuard(options = {}) {
  const config = {
    windowMs: options.windowMs ?? 60_000,
    max: options.max ?? 60,
    message: options.message ?? 'Too Many Requests',
    statusCode: options.statusCode ?? 429,
    standardHeaders: options.standardHeaders ?? true,
    legacyHeaders: options.legacyHeaders ?? false,
    skipSuccessfulRequests: options.skipSuccessfulRequests ?? false,
    skipFailedRequests: options.skipFailedRequests ?? false,
    keyGenerator: options.keyGenerator ?? defaultKeyGenerator,
    skip: options.skip ?? null,
    handler: options.handler ?? null,
    store: options.store ?? null,
  };

  // Create default store if not provided
  const store = config.store ?? new MemoryStore();
  if (store instanceof MemoryStore) {
    store.startCleanup(config.windowMs);
  }

  /**
   * The middleware function.
   */
  function middleware(req, res, next) {
    // Skip check
    if (config.skip && config.skip(req, res)) {
      return next();
    }

    const key = config.keyGenerator(req);
    const { count, resetTime } = store.increment(key, config.windowMs);
    const remaining = Math.max(0, config.max - count);
    const retryAfterSeconds = Math.ceil((resetTime - Date.now()) / 1000);

    // Attach rate limit info to request for downstream use
    req.rateLimit = {
      limit: config.max,
      current: count,
      remaining,
      resetTime: new Date(resetTime)
    };

    // Standard headers (RFC draft-7 / IETF draft)
    if (config.standardHeaders) {
      res.setHeader('RateLimit-Limit', config.max);
      res.setHeader('RateLimit-Remaining', remaining);
      res.setHeader('RateLimit-Reset', new Date(resetTime).toISOString());
      res.setHeader('RateLimit-Policy', `${config.max};w=${Math.ceil(config.windowMs / 1000)}`);
    }

    // Legacy headers
    if (config.legacyHeaders) {
      res.setHeader('X-RateLimit-Limit', config.max);
      res.setHeader('X-RateLimit-Remaining', remaining);
      res.setHeader('X-RateLimit-Reset', Math.ceil(resetTime / 1000));
    }

    if (count > config.max) {
      // Rate limit exceeded
      res.setHeader('Retry-After', retryAfterSeconds);

      if (config.handler) {
        return config.handler(req, res, next, config);
      }

      return res.status(config.statusCode).json({
        status: config.statusCode,
        error: 'Too Many Requests',
        message: config.message,
        retryAfter: retryAfterSeconds,
        resetAt: new Date(resetTime).toISOString()
      });
    }

    // Handle skipSuccessfulRequests / skipFailedRequests
    if (config.skipSuccessfulRequests || config.skipFailedRequests) {
      const originalEnd = res.end.bind(res);
      res.end = function (...args) {
        const shouldSkip =
          (config.skipSuccessfulRequests && res.statusCode < 400) ||
          (config.skipFailedRequests && res.statusCode >= 400);

        if (shouldSkip) {
          store.reset(key);
        }

        return originalEnd(...args);
      };
    }

    next();
  }

  // Expose config and store for testing
  middleware._config = config;
  middleware._store = store;

  /**
   * Reset the rate limit for a specific key (e.g., after successful auth).
   * @param {string} key
   */
  middleware.resetKey = (key) => store.reset(key);

  /**
   * Get current hit count for a key.
   * @param {string} key
   * @returns {number}
   */
  middleware.getHits = (key) => store.getCount(key, config.windowMs);

  /**
   * Destroy the middleware (cleanup store intervals).
   */
  middleware.destroy = () => {
    if (store.destroy) store.destroy();
  };

  return middleware;
}

/**
 * Default key generator — uses client IP.
 * Respects X-Forwarded-For when behind a trusted proxy.
 * @param {object} req - Express request
 * @returns {string}
 */
function defaultKeyGenerator(req) {
  // Express sets req.ip based on trust proxy setting
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

module.exports = rateGuard;
module.exports.rateGuard = rateGuard;
module.exports.MemoryStore = MemoryStore;
module.exports.default = rateGuard;
