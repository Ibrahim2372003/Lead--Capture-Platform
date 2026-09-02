import test from "node:test";
import assert from "node:assert/strict";
import { enrichIp } from "../src/lib/geo.js";

async function mockA_ok() {
  return { country: "United States", city: "Springfield" };
}
async function mockA_fails() {
  throw new Error("Provider A: connection refused");
}
async function mockB_ok() {
  return { country: "Canada", city: "Toronto" };
}
async function mockB_fails() {
  throw new Error("Provider B: connection refused");
}

test("enrichIp: provider A succeeds -> used directly, B never called", async () => {
  let bCalled = false;
  const result = await enrichIp("8.8.8.8", {
    providerA: mockA_ok,
    providerB: async () => {
      bCalled = true;
      return mockB_ok();
    },
  });
  assert.equal(result.provider, "A");
  assert.equal(result.country, "United States");
  assert.equal(bCalled, false, "B must not be called when A succeeds");
});

test("enrichIp: A fails -> falls back to B, which succeeds", async () => {
  const result = await enrichIp("8.8.8.8", { providerA: mockA_fails, providerB: mockB_ok });
  assert.equal(result.provider, "B");
  assert.equal(result.country, "Canada");
});

test("enrichIp: both A and B fail -> degrades to no-geo, never throws", async () => {
  const result = await enrichIp("8.8.8.8", { providerA: mockA_fails, providerB: mockB_fails });
  assert.equal(result.provider, null);
  assert.equal(result.country, null);
  assert.equal(result.city, null);
});

test("enrichIp: a missing IP short-circuits to no-geo without calling either provider", async () => {
  let calledEither = false;
  const track = async () => {
    calledEither = true;
    return { country: "x", city: "y" };
  };
  const result = await enrichIp(null, { providerA: track, providerB: track });
  assert.equal(result.provider, null);
  assert.equal(calledEither, false);
});

test("callProviderA/B respect the GEO_PROVIDER_*_DOWN env toggle (for a live manual demo)", async () => {
  const { callProviderA } = await import("../src/lib/geo.js");
  process.env.GEO_PROVIDER_A_DOWN = "true";
  await assert.rejects(() => callProviderA("8.8.8.8"), /forced down/);
  delete process.env.GEO_PROVIDER_A_DOWN;
});
