import { test } from "node:test";
import assert from "node:assert/strict";
import { findProblems } from "../../src/collector/overview";

const snap = <T>(value: T, error: string | null = null) => ({ value, at: 1, error });
const base = { projects: snap([]), machine: null, storage: null, notices: null, disks: snap([]) };

test("names what is wrong, worst first", () => {
  const p = findProblems({ ...base,
    projects: snap([{ name: "app", containers: [{ name: "web", state: "stopped", health: null }] }]) as never,
    storage: snap({ pools: [{ name: "tank", healthy: false, size: 10, allocated: 1 }], copies: [] }) as never,
    disks: snap([{ tail: "1234", state: "warn", device: "/dev/sda", error: null }]) as never });
  assert.deepEqual(p.map((x) => [x.level, x.text]), [
    ["bad", "Pool tank is not healthy."], ["bad", "app: web is stopped."], ["warn", "Disk …1234 needs watching."]]);
});

test("a source that can't be read is itself a problem", () => {
  assert.match(findProblems({ ...base, disks: snap([], "no smartctl") as never })[0].text, /Disks can't be read: no smartctl/);
});
