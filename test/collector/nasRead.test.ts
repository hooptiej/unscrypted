import { test } from "node:test";
import assert from "node:assert/strict";
import { readStorage, readNotices, readMachine } from "../../src/collector/nasRead";

const fake = (replies: Record<string, unknown>) => async (m: string, p: unknown[] = []) => {
  const key = m === "reporting.netdata_get_data" ? `graph:${(p[0] as { name: string }[])[0].name}` : m;
  if (!(key in replies)) throw new Error(`unexpected ${key}`);
  return replies[key];
};
const graph = (legend: string[], data: number[][]) => [{ legend, data }];

test("pools and copies", async () => {
  const s = await readStorage(fake({
    "pool.query": [{ name: "tank", status: "ONLINE", healthy: false, size: 100, allocated: 58, scan: { end_time: { $date: 1000 }, errors: 4 } }],
    "replication.query": [{ name: "copy", state: { state: "FINISHED", datetime: { $date: 2000 } } }],
  }));
  assert.deepEqual(s.pools[0], { name: "tank", status: "ONLINE", healthy: false, size: 100, allocated: 58, scrubEnded: 1000, scrubErrors: 4 });
  assert.deepEqual(s.copies, [{ name: "copy", state: "FINISHED", at: 2000 }]);
});

test("dismissed alerts are left out, worst first", async () => {
  const n = await readNotices(fake({
    "alert.list": [{ level: "INFO", formatted: "b", datetime: { $date: 2 }, dismissed: false },
      { level: "CRITICAL", formatted: "a", datetime: { $date: 1 }, dismissed: false },
      { level: "CRITICAL", formatted: "gone", datetime: { $date: 1 }, dismissed: true }],
    "update.check_available": { status: "AVAILABLE" },
  }));
  assert.deepEqual(n.alerts.map((a) => a.text), ["a", "b"]);
  assert.equal(n.updateAvailable, true);
});

test("series are thinned to 60 points and picked by legend name", async () => {
  const rows = Array.from({ length: 3600 }, (_, i) => [i, 10, 99]);
  const m = await readMachine(fake({
    "system.info": { uptime_seconds: 90.7, physmem: 1000 },
    "graph:cpu": graph(["time", "cpu", "cpu0"], rows),
    "graph:cputemp": graph(["time", "cpu0", "cpu"], rows),
    "graph:memory": graph(["time", "available"], rows.map((r) => [r[0], 500])),
  }), null);
  assert.equal(m.cpu.length, 60);
  assert.equal(m.cpu[0], 10);
  assert.equal(m.cpuTemp[0], 99);
  assert.equal(m.memFree[0], 500);
  assert.deepEqual(m.netIn, []);
  assert.equal(m.uptime, 90);
});
