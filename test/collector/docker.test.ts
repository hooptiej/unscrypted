import { test } from "node:test";
import assert from "node:assert/strict";
import { readProjects } from "../../src/collector/docker";

const replies: Record<string, { status: number; body: string }> = {
  "/containers/app/json": { status: 200, body: JSON.stringify({ State: { Running: true, StartedAt: "2026-01-01T00:00:00Z", Health: { Status: "healthy" } }, RestartCount: 2, Config: { Image: "app:1.0" } }) },
  "/containers/gone/json": { status: 404, body: "{}" },
};

test("reports running and missing containers", async () => {
  const [p] = await readProjects([{ name: "app", containers: ["app", "gone"] }], async (path) => replies[path]);
  assert.deepEqual(p.containers, [
    { name: "app", state: "running", health: "healthy", startedAt: "2026-01-01T00:00:00Z", restarts: 2, image: "app:1.0" },
    { name: "gone", state: "missing", health: null, startedAt: null, restarts: null, image: null },
  ]);
});

test("a Docker error is a failure, not an empty list", async () => {
  await assert.rejects(readProjects([{ name: "a", containers: ["a"] }], async () => ({ status: 500, body: "boom" })), /Docker answered 500/);
});
