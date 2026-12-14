import { test } from "node:test";
import assert from "node:assert/strict";
import { readSpeed } from "../../src/dash/speed";

const reply = (body: unknown) => (async () => ({ ok: true, json: async () => body })) as unknown as typeof fetch;

test("says when it isn't set up or can't be reached", async () => {
  assert.deepEqual(await readSpeed({ url: "" }), { setUp: false });
  const down = await readSpeed({ url: "http://c", fetchImpl: (async () => { throw new Error("refused"); }) as unknown as typeof fetch });
  assert.match((down as { error: string }).error, /refused/);
});

test("passes on only the figures", async () => {
  const figures = { online: true, testing: false, down: 90, up: 9, at: 5, failed: true };
  assert.deepEqual(await readSpeed({ url: "http://c", fetchImpl: reply({ ...figures, extra: "no" }) }), { setUp: true, ...figures });
});
