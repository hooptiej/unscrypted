import { test } from "node:test";
import assert from "node:assert/strict";
import { AddressInfo } from "net";
import { createServer } from "../../src/collector/server";

const overview = { projects: { value: [], at: 5, error: null }, machine: null, storage: null, notices: null,
  disks: { value: [], at: 5, error: null }, problems: [] };

test("needs the token and returns the reading", async (t) => {
  const server = createServer("secret-token", async () => overview);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/overview`;
  const no = await fetch(url);
  assert.equal(no.status, 401);
  assert.match(((await no.json()) as { error: { happened: string } }).error.happened, /token/);
  const yes = await fetch(url, { headers: { authorization: "Bearer secret-token" } });
  assert.deepEqual(await yes.json(), overview);
});
