import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import { tempDir } from "../helpers/tmp";
import { loadHidden, saveHidden, fetchOverview } from "../../src/admin/controlRoom";

const dir = tempDir("unscr-cr-");
const tokenFile = path.join(dir, "token");
fs.writeFileSync(tokenFile, "t\n");

test("hidden panels are saved and unknown ones refused", () => {
  const file = path.join(dir, "control-room.json");
  assert.deepEqual(loadHidden(file), []);
  saveHidden(file, ["disks"]);
  assert.deepEqual(loadHidden(file), ["disks"]);
  assert.throws(() => saveHidden(file, ["nope"]), /isn't a panel/);
  fs.writeFileSync(file, "{");
  assert.throws(() => loadHidden(file), /isn't readable/);
});

test("says why the collector can't be read", async () => {
  const d = { url: "", tokenFile, settingsFile: "" };
  const reply = (r: unknown) => ({ ...d, url: "http://c", fetchImpl: (async () => r) as unknown as typeof fetch });
  await assert.rejects(fetchOverview(d), /isn't set up/);
  await assert.rejects(fetchOverview({ ...d, url: "http://c", fetchImpl: (async () => { throw new Error("refused"); }) as unknown as typeof fetch }), /couldn't be reached/);
  await assert.rejects(fetchOverview(reply({ ok: false, status: 401 })), /answered 401/);
  assert.deepEqual(await fetchOverview(reply({ ok: true, json: async () => ({ a: 1 }) })), { a: 1 });
});
