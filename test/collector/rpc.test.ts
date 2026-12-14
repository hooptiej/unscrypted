import { test } from "node:test";
import assert from "node:assert/strict";
import { createRpc } from "../../src/collector/rpc";

test("matches replies to calls and turns errors into failures", async () => {
  const sent: { id: number }[] = [];
  const rpc = createRpc((t) => sent.push(JSON.parse(t)));
  const a = rpc.call("pool.query"), b = rpc.call("alert.list");
  rpc.receive(JSON.stringify({ jsonrpc: "2.0", id: sent[1].id, error: { message: "nope", data: { reason: "Not authorized" } } }));
  rpc.receive(JSON.stringify({ jsonrpc: "2.0", id: sent[0].id, result: [1] }));
  assert.deepEqual(await a, [1]);
  await assert.rejects(b, /alert.list: Not authorized/);
});

test("a lost connection fails every waiting call, and a silent server times out", async () => {
  const rpc = createRpc(() => {});
  const a = rpc.call("system.info"); rpc.fail("connection closed");
  await assert.rejects(a, /connection closed/);
  await assert.rejects(createRpc(() => {}, 5).call("system.info"), /no answer/);
});
