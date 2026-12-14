import { test } from "node:test";
import assert from "node:assert/strict";
import { readProjects } from "../../src/collector/docker";

const replies: Record<string, { status: number; body: string }> = {
  "/containers/app/json": { status: 200, body: JSON.stringify({ State: { Running: true, StartedAt: "2026-01-01T00:00:00Z", Health: { Status: "healthy" } }, RestartCount: 2, Config: { Image: "app:1.0" } }) },
  "/containers/app/stats?stream=false": { status: 200, body: JSON.stringify({
    cpu_stats: { cpu_usage: { total_usage: 300 }, system_cpu_usage: 2000, online_cpus: 2 },
    precpu_stats: { cpu_usage: { total_usage: 50 }, system_cpu_usage: 1000 },
    memory_stats: { usage: 1000, stats: { inactive_file: 100 } } }) },
  "/containers/app/logs?stdout=1&stderr=1&tail=200": { status: 200, body: "\u0002\u0000\u0000\u0000\u0000\u0000\u0000$fine\nERROR rtsp://u:secret@h/x failed\n" },
  "/containers/gone/json": { status: 404, body: "{}" },
};

test("reports running and missing containers", async () => {
  const [p] = await readProjects([{ name: "app", containers: ["app", "gone"] }], async (path) => replies[path]);
  assert.deepEqual(p.containers, [
    { name: "app", state: "running", health: "healthy", startedAt: "2026-01-01T00:00:00Z", restarts: 2, image: "app:1.0", cpu: 50, memory: 900, errors: ["ERROR rtsp://u:***@h/x failed"] },
    { name: "gone", state: "missing", health: null, startedAt: null, restarts: null, image: null, cpu: null, memory: null, errors: [] },
  ]);
});

test("a Docker error is a failure, not an empty list", async () => {
  await assert.rejects(readProjects([{ name: "a", containers: ["a"] }], async () => ({ status: 500, body: "boom" })), /Docker answered 500/);
});
