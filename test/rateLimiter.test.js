import test from "node:test";
import assert from "node:assert/strict";
import { createWidgetRateLimiter } from "../src/lib/rateLimiter.js";

function mockReqRes(widgetId) {
  const req = { body: { widgetId } };
  let statusCode = null;
  let jsonBody = null;
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(body) {
      jsonBody = body;
    },
  };
  return { req, res, getStatus: () => statusCode, getJson: () => jsonBody };
}

test("createWidgetRateLimiter: allows requests under the limit", () => {
  let clock = 0;
  const limiter = createWidgetRateLimiter({ windowMs: 10000, max: 3, now: () => clock });
  let nextCalled = 0;

  for (let i = 0; i < 3; i += 1) {
    const { req, res } = mockReqRes("widget-1");
    limiter(req, res, () => {
      nextCalled += 1;
    });
    clock += 100;
  }

  assert.equal(nextCalled, 3, "all 3 requests within the limit should call next()");
});

test("createWidgetRateLimiter: the request that exceeds the limit gets 429, not next()", () => {
  let clock = 0;
  const limiter = createWidgetRateLimiter({ windowMs: 10000, max: 3, now: () => clock });
  let nextCalled = 0;

  for (let i = 0; i < 3; i += 1) {
    const { req, res } = mockReqRes("widget-1");
    limiter(req, res, () => nextCalled++);
    clock += 100;
  }

  const { req, res, getStatus, getJson } = mockReqRes("widget-1");
  limiter(req, res, () => nextCalled++);

  assert.equal(nextCalled, 3, "the 4th request must not reach next()");
  assert.equal(getStatus(), 429);
  assert.equal(getJson().error, "rate_limited");
});

test("createWidgetRateLimiter: different widgets have independent limits", () => {
  let clock = 0;
  const limiter = createWidgetRateLimiter({ windowMs: 10000, max: 1, now: () => clock });
  let nextCalled = 0;

  const a = mockReqRes("widget-a");
  limiter(a.req, a.res, () => nextCalled++);

  const b = mockReqRes("widget-b");
  limiter(b.req, b.res, () => nextCalled++);

  assert.equal(nextCalled, 2, "widget-b's first request must not be blocked by widget-a's limit");
});

test("createWidgetRateLimiter: once the window elapses, the limit resets", () => {
  let clock = 0;
  const limiter = createWidgetRateLimiter({ windowMs: 1000, max: 1, now: () => clock });
  let nextCalled = 0;

  const first = mockReqRes("widget-1");
  limiter(first.req, first.res, () => nextCalled++);

  const secondImmediate = mockReqRes("widget-1");
  limiter(secondImmediate.req, secondImmediate.res, () => nextCalled++);
  assert.equal(nextCalled, 1, "the second request inside the window should be blocked");

  clock += 1001; // past the window
  const third = mockReqRes("widget-1");
  limiter(third.req, third.res, () => nextCalled++);
  assert.equal(nextCalled, 2, "after the window elapses, a new request should be allowed again");
});
