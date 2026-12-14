import { test } from "node:test";
import assert from "node:assert/strict";
import { AddressInfo } from "net";
import { createServer } from "../../src/collector/server";
import { Reading } from "../../src/collector/reading";

test("needs the token and returns the reading", async (t) => {
  const server = createServer("secret-token", new Reading(async () => [{ name: "app", containers: [] }], 10, () => 5));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/projects`;
  const no = await fetch(url);
  assert.equal(no.status, 401);
  assert.match(((await no.json()) as { error: { happened: string } }).error.happened, /token/);
  const yes = await fetch(url, { headers: { authorization: "Bearer secret-token" } });
  assert.deepEqual(await yes.json(), { value: [{ name: "app", containers: [] }], at: 5, error: null });
});
