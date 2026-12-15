import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import { tempDir } from "../helpers/tmp";
import { SpeedKeeper } from "../../src/collector/speedKeeper";

const make = (every: number) => {
  const c = { t: 1_000_000, up: true, runs: 0, fail: false };
  const file = path.join(tempDir("unscr-speed-"), "speed.json");
  const keeper = new SpeedKeeper({ file, now: () => c.t, probe: async () => c.up, everyMinutes: () => every,
    run: async () => { c.runs++; if (c.fail) throw new Error("boom"); return '[{"download":100,"upload":10,"ping":5}]'; } });
  const after = async (seconds: number) => { c.t += seconds * 1000; await keeper.tick(); };
  return { c, keeper, after, file };
};

test("first test after a minute, then on the interval", async () => {
  const { c, keeper, after } = make(10);
  await after(0); await after(30); assert.equal(c.runs, 0);
  await after(31); assert.equal(c.runs, 1); assert.equal(keeper.state().last!.down, 100);
  await after(599); assert.equal(c.runs, 1);
  await after(2); assert.equal(c.runs, 2);
});

test("'only after connection changes' tests once the line is back and steady", async () => {
  const { c, keeper, after } = make(0);
  await after(0); await after(3600); assert.equal(c.runs, 0);
  c.up = false; await after(15); assert.equal(keeper.state().online, false);
  c.up = true; await after(15); await after(30); assert.equal(c.runs, 0);
  await after(31); assert.equal(c.runs, 1);
});

test("a failure is kept until a good test, and history survives a restart", async () => {
  const { c, keeper, after, file } = make(10);
  await after(0); await after(61);
  c.fail = true; await after(601);
  assert.match(keeper.state().failure!.why, /boom/);
  assert.equal(keeper.state().last!.down, 100);
  const again = new SpeedKeeper({ file, now: () => c.t, probe: async () => true, everyMinutes: () => 10, run: async () => "[]" });
  assert.equal(again.state().history.length, 1);
});

test("check now runs one test, at most once a minute, and says why not", async () => {
  const { c, keeper, after } = make(0);
  await after(0);
  assert.equal(keeper.request(), null);
  assert.match(keeper.request()!, /already running/);
  await new Promise((r) => setImmediate(r));
  assert.equal(c.runs, 1);
  assert.match(keeper.request()!, /minute/);
  await after(61);
  assert.equal(keeper.request(), null);
  await new Promise((r) => setImmediate(r));
  c.up = false; await after(61);
  assert.match(keeper.request()!, /no internet/);
});
