import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import { tempDir } from "../helpers/tmp";
import { loadHidden, saveHidden, fetchOverview, askRestart } from "../../src/admin/controlRoom";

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

test("passes a restart to the collector, and passes its refusal back", async () => {
  const sent: string[] = [];
  const reply = (r: unknown) => ({ url: "http://c", tokenFile, settingsFile: "",
    fetchImpl: (async (u: string, init: RequestInit) => { sent.push(`${init.method} ${u} ${init.body}`); return r; }) as unknown as typeof fetch });
  assert.deepEqual(await askRestart(reply({ status: 202 }), "app", "admin"), { started: "app" });
  assert.deepEqual(sent, ['POST http://c/v1/restart {"container":"app","by":"admin"}']);
  await assert.rejects(askRestart(reply({ status: 409, json: async () => ({ error: { happened: "app is already restarting." } }) }), "app", "admin"), /already restarting/);
  await assert.rejects(askRestart(reply({ status: 202 }), 5, "admin"), /No container/);
});
