import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import { tempDir } from "../helpers/tmp";
import { Restarter, RestartOptions } from "../../src/collector/restart";

const dir = tempDir("unscr-restart-");
let n = 0;
const inspect = (running: boolean, health?: string) =>
  async () => ({ status: 200, body: JSON.stringify({ State: { Running: running, ...(health ? { Health: { Status: health } } : {}) } }) });

function make(over: Partial<RestartOptions> = {}) {
  const posted: string[] = [];
  let clock = 1000;
  const opts: RestartOptions = { file: path.join(dir, `r${n++}.json`), allowed: ["app"],
    post: async (p) => { posted.push(p); return { status: 204, body: "" }; },
    get: inspect(true, "healthy"), now: () => clock, sleep: async (ms) => { clock += ms; }, ...over };
  return { opts, posted, r: new Restarter(opts) };
}

test("restarts a listed container and records who and when", async () => {
  const { r, posted, opts } = make();
  assert.equal(r.request("app", "admin"), null);
  await r.settled();
  assert.deepEqual(posted, ["/containers/app/restart"]);
  assert.deepEqual(r.list(), [{ container: "app", by: "admin", at: 1000, state: "ok", detail: "It came back healthy.", doneAt: 1000 }]);
  assert.deepEqual(new Restarter(opts).list(), r.list());
});

test("refuses anything off the list, and a second press while busy", async () => {
  const { r, posted } = make();
  assert.match(r.request("other", "admin")!, /isn't in the collector's list/);
  assert.equal(r.request("app", "admin"), null);
  assert.match(r.request("app", "admin")!, /already restarting/);
  await r.settled();
  assert.equal(posted.length, 1);
});

test("says why a restart did not work", async () => {
  const refused = make({ post: async () => ({ status: 500, body: JSON.stringify({ message: "cannot stop" }) }) });
  refused.r.request("app", "admin");
  await refused.r.settled();
  assert.equal(refused.r.list()[0].state, "failed");
  assert.match(refused.r.list()[0].detail!, /500.*cannot stop/);

  const down = make({ get: inspect(false) });
  down.r.request("app", "admin");
  await down.r.settled();
  assert.match(down.r.list()[0].detail!, /did not come back.*stopped/);

  const sick = make({ get: inspect(true, "unhealthy") });
  sick.r.request("app", "admin");
  await sick.r.settled();
  assert.match(sick.r.list()[0].detail!, /unhealthy/);
});

test("waits through 'starting', and accepts a container with no health check", async () => {
  let calls = 0;
  const slow = make({ get: async () => (++calls < 3 ? inspect(true, "starting")() : inspect(true, "healthy")()) });
  slow.r.request("app", "admin");
  await slow.r.settled();
  assert.equal(slow.r.list()[0].state, "ok");
  const plain = make({ get: inspect(true) });
  plain.r.request("app", "admin");
  await plain.r.settled();
  assert.match(plain.r.list()[0].detail!, /no health check/);
});

test("a restart cut off by the collector stopping is reported, and no record means no restart", async () => {
  const { opts } = make();
  fs.writeFileSync(opts.file, JSON.stringify([{ container: "app", by: "admin", at: 1, state: "restarting", detail: null, doneAt: null }]));
  assert.match(new Restarter(opts).list()[0].detail!, /collector stopped/);
  const blocked = make({ file: path.join(dir, "no-such-folder", "r.json") });
  assert.match(blocked.r.request("app", "admin")!, /couldn't be written/);
  assert.equal(blocked.posted.length, 0);
});
