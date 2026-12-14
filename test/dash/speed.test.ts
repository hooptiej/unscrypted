import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import { tempDir } from "../helpers/tmp";
import { readSpeed } from "../../src/dash/speed";

const tokenFile = path.join(tempDir("unscr-ws-"), "t");
fs.writeFileSync(tokenFile, "t\n");

test("says when it isn't set up or can't be reached", async () => {
  assert.deepEqual(await readSpeed({ url: "", tokenFile }), { setUp: false });
  const down = await readSpeed({ url: "http://c", tokenFile, fetchImpl: (async () => { throw new Error("refused"); }) as unknown as typeof fetch });
  assert.match((down as { error: string }).error, /refused/);
});

test("passes on only the figures", async () => {
  const body = { online: true, testing: false, last: { at: 5, down: 90, up: 9, ping: 3 }, failure: { why: "secret detail" }, history: [1] };
  const r = await readSpeed({ url: "http://c", tokenFile, fetchImpl: (async () => ({ ok: true, json: async () => body })) as unknown as typeof fetch });
  assert.deepEqual(r, { setUp: true, online: true, testing: false, down: 90, up: 9, at: 5, failed: true });
});
