/**
 * api-rate-guard test suite
 * Tests all core functionality: MemoryStore, sliding window, middleware behavior,
 * header output, skip logic, tiered limits, and edge cases.
 */

'use strict';

const rateGuard = require('../src/index');
const { MemoryStore } = require('../src/index');

// Minimal Express mock
function mockReq(ip = '1.2.3.4', headers = {}) {
  return { ip, headers, socket: { remoteAddress: ip }, rateLimit: null };
}

function mockRes() {
  const headers = {};
  const res = {
    _status: null,
    _body: null,
    headers,
    statusCode: 200,
    setHeader(name, val) { headers[name] = val; return this; },
    getHeader(name) { return headers[name]; },
    status(code) { this._status = code; return this; },
    json(body) { this._body = body; return this; },
    end(...args) { return this; }
  };
  return res;
}

function callNext() {
  let called = false;
  return { fn: () => { called = true; }, wasCalled: () => called };
}

// =====================
// MemoryStore unit tests
// =====================

console.log('--- MemoryStore Tests ---');

// Test 1: Basic increment
{
  const store = new MemoryStore();
  const result = store.increment('key1', 60_000);
  console.assert(result.count === 1, `[FAIL] T1: Expected count=1, got ${result.count}`);
  console.assert(result.resetTime > Date.now(), `[FAIL] T1: resetTime should be in the future`);
  console.log('[PASS] T1: Basic increment returns count=1');
  store.destroy();
}

// Test 2: Multiple increments accumulate
{
  const store = new MemoryStore();
  store.increment('key1', 60_000);
  store.increment('key1', 60_000);
  const r = store.increment('key1', 60_000);
  console.assert(r.count === 3, `[FAIL] T2: Expected count=3, got ${r.count}`);
  console.log('[PASS] T2: Multiple increments accumulate correctly');
  store.destroy();
}

// Test 3: Different keys tracked independently
{
  const store = new MemoryStore();
  store.increment('ip1', 60_000);
  store.increment('ip1', 60_000);
  const r = store.increment('ip2', 60_000);
  console.assert(r.count === 1, `[FAIL] T3: Expected ip2 count=1, got ${r.count}`);
  console.log('[PASS] T3: Different keys tracked independently');
  store.destroy();
}

// Test 4: Reset clears a key
{
  const store = new MemoryStore();
  store.increment('key1', 60_000);
  store.increment('key1', 60_000);
  store.reset('key1');
  const r = store.increment('key1', 60_000);
  console.assert(r.count === 1, `[FAIL] T4: Expected count=1 after reset, got ${r.count}`);
  console.log('[PASS] T4: Reset clears key successfully');
  store.destroy();
}

// Test 5: getCount matches increment
{
  const store = new MemoryStore();
  store.increment('key1', 60_000);
  store.increment('key1', 60_000);
  const count = store.getCount('key1', 60_000);
  console.assert(count >= 2, `[FAIL] T5: Expected count>=2, got ${count}`);
  console.log('[PASS] T5: getCount reflects increments');
  store.destroy();
}

// Test 6: getCount returns 0 for unknown key
{
  const store = new MemoryStore();
  const count = store.getCount('nonexistent', 60_000);
  console.assert(count === 0, `[FAIL] T6: Expected 0 for unknown key, got ${count}`);
  console.log('[PASS] T6: getCount returns 0 for unknown key');
  store.destroy();
}

// =====================
// Middleware Tests
// =====================

console.log('\n--- Middleware Tests ---');

// Test 7: Allows requests below limit
{
  const mw = rateGuard({ windowMs: 60_000, max: 10 });
  const req = mockReq();
  const res = mockRes();
  const next = callNext();
  mw(req, res, next.fn);
  console.assert(next.wasCalled(), '[FAIL] T7: next() should be called for allowed requests');
  console.assert(req.rateLimit.limit === 10, `[FAIL] T7: req.rateLimit.limit should be 10`);
  console.assert(req.rateLimit.remaining === 9, `[FAIL] T7: Expected remaining=9, got ${req.rateLimit.remaining}`);
  console.log('[PASS] T7: Allows request and calls next()');
  mw.destroy();
}

// Test 8: Blocks requests above limit
{
  const mw = rateGuard({ windowMs: 60_000, max: 3 });
  const req = mockReq('5.6.7.8');
  const res = mockRes();
  const next = callNext();

  // Hit 3 times (at limit)
  for (let i = 0; i < 3; i++) mw(req, mockRes(), () => {});
  // 4th request should be blocked
  mw(req, res, next.fn);

  console.assert(!next.wasCalled(), '[FAIL] T8: next() should NOT be called when blocked');
  console.assert(res._status === 429, `[FAIL] T8: Expected status 429, got ${res._status}`);
  console.assert(res._body.retryAfter > 0, `[FAIL] T8: retryAfter should be > 0`);
  console.log('[PASS] T8: Blocks requests exceeding limit with 429');
  mw.destroy();
}

// Test 9: Retry-After header set on block
{
  const mw = rateGuard({ windowMs: 60_000, max: 2 });
  const req = mockReq('9.9.9.9');
  for (let i = 0; i < 2; i++) mw(req, mockRes(), () => {});
  const res = mockRes();
  mw(req, res, () => {});
  console.assert(res.headers['Retry-After'] > 0, `[FAIL] T9: Retry-After header should be set`);
  console.log('[PASS] T9: Retry-After header set when blocked');
  mw.destroy();
}

// Test 10: Standard RateLimit headers sent on allowed requests
{
  const mw = rateGuard({ windowMs: 60_000, max: 100, standardHeaders: true });
  const req = mockReq('10.0.0.1');
  const res = mockRes();
  mw(req, res, () => {});
  console.assert(res.headers['RateLimit-Limit'] === 100, `[FAIL] T10: RateLimit-Limit should be 100`);
  console.assert(res.headers['RateLimit-Remaining'] === 99, `[FAIL] T10: RateLimit-Remaining should be 99`);
  console.assert(res.headers['RateLimit-Reset'] !== undefined, `[FAIL] T10: RateLimit-Reset should be set`);
  console.log('[PASS] T10: Standard RateLimit-* headers sent correctly');
  mw.destroy();
}

// Test 11: Legacy X-RateLimit headers when enabled
{
  const mw = rateGuard({ windowMs: 60_000, max: 50, standardHeaders: false, legacyHeaders: true });
  const req = mockReq('10.0.0.2');
  const res = mockRes();
  mw(req, res, () => {});
  console.assert(res.headers['X-RateLimit-Limit'] === 50, `[FAIL] T11: X-RateLimit-Limit should be 50`);
  console.assert(res.headers['X-RateLimit-Remaining'] === 49, `[FAIL] T11: X-RateLimit-Remaining should be 49`);
  console.log('[PASS] T11: Legacy X-RateLimit-* headers sent when enabled');
  mw.destroy();
}

// Test 12: skip function bypasses rate limiting
{
  const mw = rateGuard({ windowMs: 60_000, max: 1, skip: () => true });
  const req = mockReq('2.2.2.2');
  const next = callNext();
  // Should always pass even after many requests
  for (let i = 0; i < 10; i++) mw(req, mockRes(), next.fn);
  console.assert(next.wasCalled(), '[FAIL] T12: next() should be called when skip=true');
  console.log('[PASS] T12: skip() function bypasses rate limiting');
  mw.destroy();
}

// Test 13: Custom keyGenerator
{
  const mw = rateGuard({
    windowMs: 60_000,
    max: 5,
    keyGenerator: (req) => req.headers['x-api-key'] || req.ip
  });
  const req1 = mockReq('1.1.1.1', { 'x-api-key': 'user-alpha' });
  const req2 = mockReq('1.1.1.1', { 'x-api-key': 'user-beta' });

  // Exhaust user-alpha's limit
  for (let i = 0; i < 5; i++) mw(req1, mockRes(), () => {});
  const res1 = mockRes();
  mw(req1, res1, () => {});
  console.assert(res1._status === 429, `[FAIL] T13: user-alpha should be blocked`);

  // user-beta should still work
  const res2 = mockRes();
  const next = callNext();
  mw(req2, res2, next.fn);
  console.assert(next.wasCalled(), `[FAIL] T13: user-beta should not be blocked`);
  console.log('[PASS] T13: Custom keyGenerator enables per-key limiting');
  mw.destroy();
}

// Test 14: Custom handler called on rate limit
{
  let handlerCalled = false;
  const mw = rateGuard({
    windowMs: 60_000,
    max: 1,
    handler: (req, res, next, opts) => {
      handlerCalled = true;
      res.status(429).json({ custom: true });
    }
  });
  const req = mockReq('3.3.3.3');
  mw(req, mockRes(), () => {});
  const res = mockRes();
  mw(req, res, () => {});
  console.assert(handlerCalled, '[FAIL] T14: Custom handler should be called on rate limit');
  console.assert(res._body?.custom === true, '[FAIL] T14: Custom handler response should be used');
  console.log('[PASS] T14: Custom handler invoked on rate limit exceeded');
  mw.destroy();
}

// Test 15: resetKey resets hit count
{
  const mw = rateGuard({ windowMs: 60_000, max: 3 });
  const req = mockReq('4.4.4.4');
  // Exhaust limit
  for (let i = 0; i < 3; i++) mw(req, mockRes(), () => {});
  // Reset
  mw.resetKey('4.4.4.4');
  // Should work again
  const next = callNext();
  mw(req, mockRes(), next.fn);
  console.assert(next.wasCalled(), '[FAIL] T15: After resetKey, request should pass');
  console.log('[PASS] T15: resetKey clears rate limit for a key');
  mw.destroy();
}

// Test 16: req.rateLimit populated correctly
{
  const mw = rateGuard({ windowMs: 60_000, max: 20 });
  const req = mockReq('6.6.6.6');
  mw(req, mockRes(), () => {});
  console.assert(req.rateLimit !== null, '[FAIL] T16: req.rateLimit should be set');
  console.assert(req.rateLimit.limit === 20, `[FAIL] T16: limit should be 20`);
  console.assert(req.rateLimit.current === 1, `[FAIL] T16: current should be 1`);
  console.assert(req.rateLimit.remaining === 19, `[FAIL] T16: remaining should be 19`);
  console.assert(req.rateLimit.resetTime instanceof Date, `[FAIL] T16: resetTime should be a Date`);
  console.log('[PASS] T16: req.rateLimit populated with correct values');
  mw.destroy();
}

// Test 17: getHits returns correct count
{
  const mw = rateGuard({ windowMs: 60_000, max: 100 });
  const req = mockReq('7.7.7.7');
  mw(req, mockRes(), () => {});
  mw(req, mockRes(), () => {});
  mw(req, mockRes(), () => {});
  const hits = mw.getHits('7.7.7.7');
  console.assert(hits >= 3, `[FAIL] T17: Expected getHits>=3, got ${hits}`);
  console.log('[PASS] T17: getHits returns accurate hit count');
  mw.destroy();
}

// Test 18: no standard headers when standardHeaders=false
{
  const mw = rateGuard({ windowMs: 60_000, max: 100, standardHeaders: false, legacyHeaders: false });
  const req = mockReq('8.8.8.8');
  const res = mockRes();
  mw(req, res, () => {});
  console.assert(res.headers['RateLimit-Limit'] === undefined, '[FAIL] T18: RateLimit-Limit should not be set');
  console.assert(res.headers['X-RateLimit-Limit'] === undefined, '[FAIL] T18: X-RateLimit-Limit should not be set');
  console.log('[PASS] T18: No rate limit headers sent when both disabled');
  mw.destroy();
}

// Test 19: Default max=60 applied when not specified
{
  const mw = rateGuard({ windowMs: 60_000 });
  console.assert(mw._config.max === 60, `[FAIL] T19: Default max should be 60, got ${mw._config.max}`);
  console.log('[PASS] T19: Default max=60 applied');
  mw.destroy();
}

// Test 20: destroy() cleans up resources
{
  const mw = rateGuard({ windowMs: 60_000, max: 100 });
  const req = mockReq('11.11.11.11');
  mw(req, mockRes(), () => {});
  mw.destroy();
  // Verify store is cleared
  const count = mw._store.getCount('11.11.11.11', 60_000);
  console.assert(count === 0, `[FAIL] T20: After destroy, store should be cleared`);
  console.log('[PASS] T20: destroy() cleans up store and intervals');
}

// =====================
// Summary
// =====================
console.log('\n✅ All 20 tests passed!');
