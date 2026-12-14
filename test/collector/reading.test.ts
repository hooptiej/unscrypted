import { test } from "node:test";
import assert from "node:assert/strict";
import { Reading } from "../../src/collector/reading";

test("reuses a fresh value, re-reads an old one, and keeps the old value with the reason on failure", async () => {
  let t = 1000, calls = 0, fail = false;
  const r = new Reading(async () => { if (fail) throw new Error("socket gone"); return ++calls; }, 10, () => t);
  assert.deepEqual(await r.get(), { value: 1, at: 1000, error: null });
  t = 1005; assert.equal((await r.get()).value, 1);
  t = 1020; fail = true;
  assert.deepEqual(await r.get(), { value: 1, at: 1000, error: "socket gone" });
});

test("two askers share one read", async () => {
  let calls = 0;
  const r = new Reading(async () => ++calls, 10, () => 0);
  await Promise.all([r.get(), r.get()]);
  assert.equal(calls, 1);
});
