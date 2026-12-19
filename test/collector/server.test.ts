import { test } from "node:test";
import assert from "node:assert/strict";
import { AddressInfo } from "net";
import { createServer } from "../../src/collector/server";

const overview = { projects: { value: [], at: 5, error: null }, machine: null, storage: null, notices: null, speed: { value: null, at: null, error: null },
  disks: { value: [], at: 5, error: null }, problems: [], restarts: [] };

test("needs the token and returns the reading", async (t) => {
  const asked: string[] = [];
  const server = createServer("secret-token", async () => overview, () => ({ online: true, testing: false, last: { at: 5, down: 9, up: 1, ping: 2 }, failure: { why: "detail" }, history: [] }) as never, () => "A test is already running.",
    (container, by) => { asked.push(`${container} by ${by}`); return container === "app" ? null : "Not listed."; });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/overview`;
  const speed = url.replace("overview", "speed");
  assert.deepEqual(await (await fetch(speed)).json(), { online: true, testing: false, down: 9, up: 1, at: 5, failed: true });
  const busy = await fetch(`${speed}/test`, { method: "POST" });
  assert.equal(busy.status, 409);
  assert.match(JSON.stringify(await busy.json()), /already running/);
  const no = await fetch(url);
  assert.equal(no.status, 401);
  assert.match(((await no.json()) as { error: { happened: string } }).error.happened, /token/);
  const yes = await fetch(url, { headers: { authorization: "Bearer secret-token" } });
  assert.deepEqual(await yes.json(), overview);
  const restart = url.replace("overview", "restart");
  const press = (body: string, token = "secret-token") => fetch(restart, { method: "POST", headers: { authorization: `Bearer ${token}` }, body });
  assert.equal((await press('{"container":"app"}', "wrong")).status, 401);
  assert.equal((await press("{")).status, 400);
  assert.equal((await press('{"container":"nope"}')).status, 409);
  assert.equal((await press('{"container":"app","by":"admin"}')).status, 202);
  assert.deepEqual(asked, ["nope by unknown", "app by admin"]);
});
