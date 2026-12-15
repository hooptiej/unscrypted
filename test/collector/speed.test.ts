import { test } from "node:test";
import assert from "node:assert/strict";
import { parseResult } from "../../src/collector/speed";

test("keeps the figures and drops everything else", () => {
  const r = parseResult(JSON.stringify([{ download: 471.83, upload: 24.62, ping: 40.87, client: { ip: "192.0.2.1" } }]), 7);
  assert.deepEqual(r, { at: 7, down: 471.8, up: 24.6, ping: 40.9 });
});

test("an answer without figures is a failure, not a zero", () => {
  assert.throws(() => parseResult("[]", 0), /no result/);
  assert.throws(() => parseResult("oops", 0), /couldn't be read/);
});
