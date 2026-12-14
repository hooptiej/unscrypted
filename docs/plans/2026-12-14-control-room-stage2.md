# Control Room, Stage 2 (NAS and disk sources, the page) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A signed-in, read-only control room page showing the NAS, its disks and each project's containers.

**Architecture:** The collector gains two sources (the NAS JSON-RPC websocket and `smartctl`) and richer container data, and serves one `GET /v1/overview`. The admin server proxies it behind the existing sign-in and serves the page and its hide switches.

**Tech Stack:** Node 22, TypeScript (CommonJS), `ws` 8.23.2, `@types/ws` 8.18.2, smartmontools 7.3-1+b1, `node:test` via `tsx`, plain HTML/CSS/JS.

**Spec:** `docs/specs/2026-12-14-control-room-design.md`; API findings in `docs/specs/2026-12-14-control-room-trial.md`; look in `docs/mocks/control-room-mock.html` (issue #128).

**Not in this stage:** internet speed and its slider (stage 3), restart (stage 4), cameras panel (stage 3).

## Global Constraints

- Public repo: no host addresses, disk serials, interface names or private project names in code, tests or docs. Fixtures use made-up values.
- Versions pinned exactly. Nothing house-specific baked in.
- Never fail silently. A source that fails keeps its last value, shows its age and says why.
- A problem found by a hidden panel still raises the alarm banner.
- The API key is sent only after the server certificate's SHA-256 fingerprint matches. Never log it.
- The open dashboard server gets none of this data.
- Branch `claude/control-room-stage2`. `npm test` and `npm run typecheck` pass before each commit. Commit messages end with the attribution line in use.

## Settings the collector reads

| Env | Meaning |
|---|---|
| `UNSCRYPTED_NAS_URL` | e.g. `wss://nas.example/api/current`; empty means "not set up" |
| `UNSCRYPTED_NAS_KEY_FILE` | default `/run/secrets/nas_key` |
| `UNSCRYPTED_NAS_FINGERPRINT` | SHA-256 certificate fingerprint, `AA:BB:...` |
| `UNSCRYPTED_NAS_IFACE` | network interface to graph |

`collector.json` gains an optional `"disks": ["/dev/sda", "/dev/nvme0n1"]`.

---

### Task 1: NAS RPC client

**Files:** Create `src/collector/rpc.ts`, `src/collector/nas.ts`, `test/collector/rpc.test.ts`. Modify `package.json`, `package-lock.json`.

**Interfaces:** Produces `type NasCall = (method: string, params?: unknown[]) => Promise<any>`; `createRpc(send: (text: string) => void, timeoutMs?: number): { call: NasCall; receive(text: string): void; fail(reason: string): void }`; `nasCall(o: NasOptions): NasCall` with `NasOptions { url: string; key: () => string; fingerprint: string }`.

- [ ] **Step 1:** `npm install --save-exact ws@8.23.2 && npm install --save-exact -D @types/ws@8.18.2`
- [ ] **Step 2: Failing test**

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRpc } from "../../src/collector/rpc";

test("matches replies to calls and turns errors into failures", async () => {
  const sent: any[] = [];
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
```

- [ ] **Step 3:** `npx tsx --test test/collector/rpc.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 4: Implement `rpc.ts`**

```ts
export type NasCall = (method: string, params?: unknown[]) => Promise<any>;

interface Waiting { method: string; resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

export function createRpc(send: (text: string) => void, timeoutMs = 20_000) {
  let next = 1;
  const waiting = new Map<number, Waiting>();
  const take = (id: number) => { const w = waiting.get(id); if (w) { waiting.delete(id); clearTimeout(w.timer); } return w; };
  return {
    call: ((method, params = []) => new Promise((resolve, reject) => {
      const id = next++;
      const timer = setTimeout(() => take(id)?.reject(new Error(`${method}: no answer from the NAS`)), timeoutMs);
      waiting.set(id, { method, resolve, reject, timer });
      send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    })) as NasCall,
    receive(text: string): void {
      const m = JSON.parse(text);
      const w = take(m.id);
      if (!w) return;
      if (m.error) w.reject(new Error(`${w.method}: ${m.error.data?.reason ?? m.error.message}`));
      else w.resolve(m.result);
    },
    fail(reason: string): void {
      for (const id of [...waiting.keys()]) { const w = take(id)!; w.reject(new Error(`${w.method}: ${reason}`)); }
    },
  };
}
```

- [ ] **Step 5: Implement `nas.ts`** (connects on first use, checks the certificate before the key leaves)

```ts
import WebSocket from "ws";
import { TLSSocket } from "tls";
import { createRpc, NasCall } from "./rpc";

export interface NasOptions { url: string; key: () => string; fingerprint: string }

export function nasCall(o: NasOptions): NasCall {
  let live: Promise<NasCall> | null = null;
  const open = () => new Promise<NasCall>((resolve, reject) => {
    const ws = new WebSocket(o.url, { rejectUnauthorized: false, handshakeTimeout: 10_000 });
    const rpc = createRpc((t) => ws.send(t));
    const drop = (reason: string) => { live = null; rpc.fail(reason); reject(new Error(reason)); ws.terminate(); };
    let pinned = false;
    ws.on("upgrade", (res) => { pinned = (res.socket as TLSSocket).getPeerCertificate?.().fingerprint256 === o.fingerprint; });
    ws.on("open", () => {
      if (!pinned) return drop("The NAS certificate doesn't match UNSCRYPTED_NAS_FINGERPRINT, so the key was not sent.");
      rpc.call("auth.login_with_api_key", [o.key()])
        .then((ok) => (ok === true ? resolve(rpc.call) : drop("The NAS refused the API key.")))
        .catch((e: Error) => drop(e.message));
    });
    ws.on("message", (d) => rpc.receive(String(d)));
    ws.on("error", (e) => drop(`Couldn't reach the NAS (${e.message})`));
    ws.on("close", () => drop("The NAS closed the connection."));
  });
  return async (method, params) => (await (live ??= open()))(method, params);
}
```

- [ ] **Step 6:** `npm test && npm run typecheck`, then `git add -A src/collector test/collector package.json package-lock.json && git commit -m "feat: collector talks to the NAS with a pinned certificate (#128)"`

### Task 2: NAS readings

**Files:** Create `src/collector/nasRead.ts`, `test/collector/nasRead.test.ts`.

**Interfaces:**
- Consumes: `NasCall`.
- Produces:

```ts
export interface Pool { name: string; status: string; healthy: boolean; size: number; allocated: number; scrubEnded: number | null; scrubErrors: number | null }
export interface Alert { level: string; text: string; at: number | null }
export interface Copy { name: string; state: string; at: number | null }
export interface Storage { pools: Pool[]; copies: Copy[] }
export interface Notices { alerts: Alert[]; updateAvailable: boolean }
export interface Machine { uptime: number; memTotal: number; memFree: number[]; cpu: number[]; cpuTemp: number[]; netIn: number[]; netOut: number[] }
export function readStorage(call: NasCall): Promise<Storage>
export function readNotices(call: NasCall): Promise<Notices>
export function readMachine(call: NasCall, iface: string | null): Promise<Machine>
```
Times are ms since 1970. Series hold the last hour as at most 60 points. Network is in kbit/s.

- [ ] **Step 1: Failing test**

```ts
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
```

- [ ] **Step 2:** run it. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** (the interfaces above, plus)

```ts
import { NasCall } from "./rpc";

const ms = (d: unknown): number | null => (d && typeof (d as { $date?: unknown }).$date === "number" ? (d as { $date: number }).$date : null);
const RANK: Record<string, number> = { EMERGENCY: 0, ALERT: 1, CRITICAL: 2, ERROR: 3, WARNING: 4, NOTICE: 5, INFO: 6 };

export async function readStorage(call: NasCall): Promise<Storage> {
  const [pools, copies] = await Promise.all([call("pool.query"), call("replication.query")]);
  return {
    pools: pools.map((p: any) => ({ name: p.name, status: p.status, healthy: p.healthy, size: p.size, allocated: p.allocated,
      scrubEnded: ms(p.scan?.end_time), scrubErrors: p.scan?.errors ?? null })),
    copies: copies.map((c: any) => ({ name: c.name, state: c.state?.state ?? "UNKNOWN", at: ms(c.state?.datetime) })),
  };
}

export async function readNotices(call: NasCall): Promise<Notices> {
  const [alerts, update] = await Promise.all([call("alert.list"), call("update.check_available")]);
  return {
    alerts: alerts.filter((a: any) => !a.dismissed)
      .map((a: any) => ({ level: a.level, text: a.formatted, at: ms(a.datetime) }))
      .sort((x: Alert, y: Alert) => (RANK[x.level] ?? 9) - (RANK[y.level] ?? 9)),
    updateAvailable: update.status === "AVAILABLE",
  };
}

async function series(call: NasCall, graph: { name: string; identifier?: string }, columns: string[]): Promise<number[][]> {
  const [g] = await call("reporting.netdata_get_data", [[graph], { unit: "HOUR" }]);
  return columns.map((c) => {
    const i = g.legend.indexOf(c);
    if (i < 0) throw new Error(`The NAS graph "${graph.name}" has no column "${c}".`);
    const step = Math.max(1, Math.ceil(g.data.length / 60));
    const out: number[] = [];
    for (let r = 0; r < g.data.length; r += step) out.push(g.data[r][i] ?? 0);
    return out;
  });
}

export async function readMachine(call: NasCall, iface: string | null): Promise<Machine> {
  const [info, [cpu], [cpuTemp], [memFree], net] = await Promise.all([
    call("system.info"),
    series(call, { name: "cpu" }, ["cpu"]),
    series(call, { name: "cputemp" }, ["cpu"]),
    series(call, { name: "memory" }, ["available"]),
    iface ? series(call, { name: "interface", identifier: iface }, ["received", "sent"]) : Promise.resolve([[], []] as number[][]),
  ]);
  return { uptime: Math.floor(info.uptime_seconds), memTotal: info.physmem, memFree, cpu, cpuTemp, netIn: net[0], netOut: net[1] };
}
```

- [ ] **Step 4:** run the test (PASS), `npm run typecheck`, commit `feat: collector NAS readings (#128)`.

### Task 3: Disk health

**Files:** Create `src/collector/disks.ts`, `test/collector/disks.test.ts`. Modify `src/collector/config.ts`, `test/collector/config.test.ts`.

**Interfaces:** Produces `interface Disk { device: string; tail: string; model: string; temperature: number | null; moved: number | null; unreadable: number | null; selfTest: string | null; state: "ok" | "warn" | "bad"; error: string | null }`; `parseSmart(device: string, json: string): Disk`; `readDisks(devices: string[], run?: (device: string) => Promise<string>): Promise<Disk[]>`; `parseDisks(text: string): string[]` in `config.ts`.

`tail` is the last four characters of the serial; the full serial never leaves the collector.

- [ ] **Step 1: Failing tests**

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSmart, readDisks } from "../../src/collector/disks";

const attr = (id: number, value: number) => ({ id, raw: { value } });
const sata = (moved: number, pending: number, passed = true) => JSON.stringify({
  serial_number: "ABCD1234", model_name: "Model", temperature: { current: 40 },
  ata_smart_attributes: { table: [attr(5, moved), attr(197, pending)] },
  ata_smart_self_test_log: { standard: { table: [{ status: { string: passed ? "Completed without error" : "Completed: read failure", passed } }] } },
});

test("grades a SATA disk", () => {
  assert.equal(parseSmart("/dev/sda", sata(0, 0)).state, "ok");
  assert.equal(parseSmart("/dev/sda", sata(5, 0)).state, "warn");
  const bad = parseSmart("/dev/sda", sata(0, 16));
  assert.deepEqual([bad.state, bad.unreadable, bad.tail], ["bad", 16, "1234"]);
  assert.equal(parseSmart("/dev/sda", sata(0, 0, false)).state, "bad");
});

test("reads an NVMe disk", () => {
  const d = parseSmart("/dev/nvme0n1", JSON.stringify({ serial_number: "XY99", model_name: "N", temperature: { current: 30 },
    nvme_smart_health_information_log: { media_errors: 0, critical_warning: 0 } }));
  assert.deepEqual([d.state, d.moved, d.temperature], ["ok", null, 30]);
});

test("a disk that can't be read says why and is not ok", async () => {
  const [d] = await readDisks(["/dev/sdz"], async () => JSON.stringify({ smartctl: { messages: [{ string: "Permission denied" }] } }));
  assert.equal(d.state, "warn");
  assert.match(d.error!, /Permission denied/);
});
```

Add to `config.test.ts`:

```ts
test("reads the disk list and rejects other paths", () => {
  assert.deepEqual(parseDisks('{"disks":["/dev/sda","/dev/nvme0n1"]}'), ["/dev/sda", "/dev/nvme0n1"]);
  assert.deepEqual(parseDisks("{}"), []);
  assert.throws(() => parseDisks('{"disks":["/etc/passwd"]}'), /isn't a disk/);
});
```

- [ ] **Step 2:** run both files. Expected: FAIL.
- [ ] **Step 3: Implement** `parseDisks` in `config.ts`:

```ts
export function parseDisks(text: string): string[] {
  const list = (JSON.parse(text) as { disks?: unknown }).disks ?? [];
  if (!Array.isArray(list)) throw bad('"disks" must be a list.');
  for (const d of list) if (typeof d !== "string" || !/^\/dev\/(sd[a-z]+|nvme\d+n\d+)$/.test(d)) throw bad(`"${String(d)}" isn't a disk.`);
  return list as string[];
}
```

and `disks.ts`:

```ts
import { execFile } from "child_process";

export interface Disk {
  device: string; tail: string; model: string; temperature: number | null; moved: number | null;
  unreadable: number | null; selfTest: string | null; state: "ok" | "warn" | "bad"; error: string | null;
}

export function parseSmart(device: string, json: string): Disk {
  const j = JSON.parse(json);
  const none = { device, tail: "", model: "", temperature: null, moved: null, unreadable: null, selfTest: null };
  if (!j.serial_number) {
    const why = j.smartctl?.messages?.map((m: any) => m.string).join("; ") || "smartctl gave no disk details";
    return { ...none, state: "warn", error: `Couldn't read ${device}: ${why}` };
  }
  const raw = (id: number): number | null => j.ata_smart_attributes?.table?.find((a: any) => a.id === id)?.raw?.value ?? null;
  const nvme = j.nvme_smart_health_information_log;
  const test = j.ata_smart_self_test_log?.standard?.table?.[0]?.status;
  const moved = raw(5);
  const unreadable = nvme ? nvme.media_errors : raw(197);
  const failed = test?.passed === false || nvme?.critical_warning > 0 || j.smart_status?.passed === false;
  const state = failed || (unreadable ?? 0) > 0 ? "bad" : (moved ?? 0) > 0 ? "warn" : "ok";
  return { device, tail: String(j.serial_number).slice(-4), model: j.model_name ?? "", temperature: j.temperature?.current ?? null,
    moved, unreadable, selfTest: test?.string ?? null, state, error: null };
}

/** smartctl exits non-zero for a sick disk and still prints JSON, so the output is what counts. */
function smartctl(device: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("smartctl", ["-j", "-i", "-H", "-A", "-l", "selftest", device], { timeout: 30_000 },
      (err, out) => (out ? resolve(out) : reject(new Error(err ? err.message : "no output"))));
  });
}

export function readDisks(devices: string[], run: (d: string) => Promise<string> = smartctl): Promise<Disk[]> {
  return Promise.all(devices.map((d) => run(d).then((out) => parseSmart(d, out)).catch((e: Error): Disk =>
    ({ device: d, tail: "", model: "", temperature: null, moved: null, unreadable: null, selfTest: null, state: "warn", error: `Couldn't read ${d}: ${e.message}` }))));
}
```

- [ ] **Step 4:** tests pass, typecheck, commit `feat: collector disk health (#128)`.

### Task 4: Container CPU, memory and recent errors

**Files:** Modify `src/collector/docker.ts`, `test/collector/docker.test.ts`.

**Interfaces:** `ContainerState` gains `cpu: number | null` (percent), `memory: number | null` (bytes), `errors: string[]` (up to 3 recent lines, secrets masked with `maskSecrets` from `src/util.ts`).

- [ ] **Step 1:** In the existing test add `cpu`, `memory` and `errors` to both expected objects (`cpu: 50, memory: 900, errors: ["ERROR rtsp://u:***@h/x failed"]` for `app`; `null, null, []` for `gone`) and add replies:

```ts
  "/containers/app/stats?stream=false": { status: 200, body: JSON.stringify({
    cpu_stats: { cpu_usage: { total_usage: 300 }, system_cpu_usage: 2000, online_cpus: 2 },
    precpu_stats: { cpu_usage: { total_usage: 50 }, system_cpu_usage: 1000 },
    memory_stats: { usage: 1000, stats: { inactive_file: 100 } } }) },
  "/containers/app/logs?stdout=1&stderr=1&tail=200": { status: 200, body: "\u0002\u0000\u0000\u0000\u0000\u0000\u0000$fine\nERROR rtsp://u:secret@h/x failed\n" },
```

- [ ] **Step 2:** run. Expected: FAIL on the missing fields.
- [ ] **Step 3: Implement** in `docker.ts`: import `{ maskSecrets }` from `"../util"`; only for running containers, fetch both paths and fill the fields:

```ts
function usage(s: any): { cpu: number | null; memory: number | null } {
  const used = s.cpu_stats?.cpu_usage?.total_usage - s.precpu_stats?.cpu_usage?.total_usage;
  const all = s.cpu_stats?.system_cpu_usage - s.precpu_stats?.system_cpu_usage;
  const cpu = all > 0 && used >= 0 ? Math.round((used / all) * (s.cpu_stats.online_cpus ?? 1) * 1000) / 10 : null;
  const m = s.memory_stats?.usage;
  return { cpu, memory: typeof m === "number" ? m - (s.memory_stats.stats?.inactive_file ?? 0) : null };
}

/** Docker prefixes each log chunk with an 8-byte header unless the container has a terminal. */
function errorLines(body: string): string[] {
  return body.split("\n").map((l) => l.replace(/^[\x00-\x02]\x00\x00\x00[\s\S]{4}/, ""))
    .filter((l) => /\b(error|fatal|exception|traceback)\b/i.test(l))
    .slice(-3).map((l) => maskSecrets(l).slice(0, 200));
}
```

`one()` returns `cpu: null, memory: null, errors: []` for missing and stopped containers. A failed stats or logs call throws, like a failed inspect. `socketGet`'s timeout rises to 10 s because `stats?stream=false` takes about a second.

- [ ] **Step 4:** tests pass, typecheck, commit `feat: collector container usage and errors (#128)`.

### Task 5: The overview, its problems, and the container setup

**Files:** Create `src/collector/overview.ts`, `test/collector/overview.test.ts`. Modify `src/collector/server.ts`, `src/collector/main.ts`, `test/collector/server.test.ts`, `Dockerfile`, `docker-compose.yml`, `docker-compose.test.yml`, `.env.example`, `collector.example.json`.

**Interfaces:**

```ts
export interface Overview {
  projects: Snapshot<ProjectState[]>; machine: Snapshot<Machine> | null; storage: Snapshot<Storage> | null;
  notices: Snapshot<Notices> | null; disks: Snapshot<Disk[]>; problems: Problem[];
}
export interface Problem { level: "bad" | "warn"; panel: "machine" | "storage" | "disks" | "projects" | "notices"; text: string }
export function findProblems(o: Omit<Overview, "problems">): Problem[]
```
`null` means the NAS is not set up. `createServer(token: string, read: () => Promise<Overview>)` serves `GET /v1/overview`.

- [ ] **Step 1: Failing test**

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { findProblems } from "../../src/collector/overview";

const snap = <T>(value: T, error: string | null = null) => ({ value, at: 1, error });
const base = { projects: snap([]), machine: null, storage: null, notices: null, disks: snap([]) };

test("names what is wrong, worst first", () => {
  const p = findProblems({ ...base,
    projects: snap([{ name: "app", containers: [{ name: "web", state: "stopped", health: null }] }]) as any,
    storage: snap({ pools: [{ name: "tank", healthy: false, size: 10, allocated: 1 }], copies: [] }) as any,
    disks: snap([{ tail: "1234", state: "warn", device: "/dev/sda", error: null }]) as any });
  assert.deepEqual(p.map((x) => [x.level, x.text]), [
    ["bad", "Pool tank is not healthy."], ["bad", "app: web is stopped."], ["warn", "Disk …1234 needs watching."]]);
});

test("a source that can't be read is itself a problem", () => {
  assert.match(findProblems({ ...base, disks: snap([], "no smartctl") as any })[0].text, /Disks can't be read: no smartctl/);
});
```

- [ ] **Step 2:** run. Expected: FAIL.
- [ ] **Step 3: Implement `overview.ts`**

```ts
export function findProblems(o: Omit<Overview, "problems">): Problem[] {
  const out: Problem[] = [];
  const add = (level: Problem["level"], panel: Problem["panel"], text: string) => out.push({ level, panel, text });
  for (const [panel, label, s] of [["projects", "Projects", o.projects], ["machine", "Machine figures", o.machine],
    ["storage", "Storage", o.storage], ["notices", "NAS alerts", o.notices], ["disks", "Disks", o.disks]] as const)
    if (s?.error) add("warn", panel, `${label} can't be read: ${s.error}`);
  for (const p of o.storage?.value?.pools ?? []) {
    if (!p.healthy) add("bad", "storage", `Pool ${p.name} is not healthy.`);
    else if (p.allocated / p.size > 0.85) add("warn", "storage", `Pool ${p.name} is over 85% full.`);
  }
  for (const d of o.disks.value ?? []) if (d.state !== "ok")
    add(d.state, "disks", d.error ?? `Disk …${d.tail} ${d.state === "bad" ? "is failing" : "needs watching"}.`);
  for (const p of o.projects.value ?? []) for (const c of p.containers) {
    if (c.state !== "running") add("bad", "projects", `${p.name}: ${c.name} is ${c.state}.`);
    else if (c.health === "unhealthy") add("bad", "projects", `${p.name}: ${c.name} is unhealthy.`);
  }
  for (const a of o.notices?.value?.alerts ?? []) if (["EMERGENCY", "ALERT", "CRITICAL", "ERROR"].includes(a.level)) add("bad", "notices", a.text);
  return out.sort((a, b) => (a.level === b.level ? 0 : a.level === "bad" ? -1 : 1));
}
```

- [ ] **Step 4:** Change `createServer` to take `read: () => Promise<Overview>` and serve `/v1/overview` (update `server.test.ts` to pass a stub overview and new path; the token check is unchanged). In `main.ts` build one `Reading` per source with these ages and compose them:

```ts
const nasUrl = process.env.UNSCRYPTED_NAS_URL || "";
const nas = nasUrl ? nasCall({ url: nasUrl, fingerprint: process.env.UNSCRYPTED_NAS_FINGERPRINT || "",
  key: () => need(process.env.UNSCRYPTED_NAS_KEY_FILE || "/run/secrets/nas_key", "the NAS key") }) : null;
const text = need(process.env.UNSCRYPTED_COLLECTOR_CONFIG || "/config/collector.json", "the project list");
const projectList = parseConfig(text), diskList = parseDisks(text);   // a bad file stops the start, loudly
const projects = new Reading(() => readProjects(projectList, get), 10_000);
const disks = new Reading(() => readDisks(diskList), 30 * 60_000);
const machine = nas && new Reading(() => readMachine(nas, process.env.UNSCRYPTED_NAS_IFACE || null), 10_000);
const storage = nas && new Reading(() => readStorage(nas), 5 * 60_000);
const notices = nas && new Reading(() => readNotices(nas), 5 * 60_000);
const read = async () => {
  const [p, d, m, s, n] = await Promise.all([projects.get(), disks.get(), machine?.get() ?? null, storage?.get() ?? null, notices?.get() ?? null]);
  const o = { projects: p, disks: d, machine: m, storage: s, notices: n };
  return { ...o, problems: findProblems(o) };
};
```

- [ ] **Step 5: Container setup.** In `Dockerfile`, add `ARG SMARTMONTOOLS_VERSION=7.3-1+b1` beside the other pins and `"smartmontools=${SMARTMONTOOLS_VERSION}"` to the install line (add it to the failure message's `apt-cache policy` list). In `docker-compose.yml` add to the `collector` service:

```yaml
    cap_add: ["SYS_RAWIO", "SYS_ADMIN"]
    # Read access to SATA (major 8) and NVMe namespace (major 259) block devices.
    device_cgroup_rules: ["b 8:* r", "b 259:* r"]
    environment:
      - UNSCRYPTED_NAS_URL=${UNSCRYPTED_NAS_URL:-}
      - UNSCRYPTED_NAS_FINGERPRINT=${UNSCRYPTED_NAS_FINGERPRINT:-}
      - UNSCRYPTED_NAS_IFACE=${UNSCRYPTED_NAS_IFACE:-}
```

and to its `volumes`: `- /dev:/dev:ro` and `- ./secrets/nas_key:/run/secrets/nas_key:ro`. Add the three variables to `.env.example` (commented, with `openssl s_client -connect <nas>:443 </dev/null | openssl x509 -noout -fingerprint -sha256` as how to get the fingerprint) and `"disks": ["/dev/sda"]` to `collector.example.json`.

- [ ] **Step 6:** `npm test && npm run typecheck`, commit `feat: collector overview with disks and NAS (#128)`.

### Task 6: Admin routes and hide switches

**Files:** Create `src/admin/controlRoom.ts`, `test/admin/controlRoom.test.ts`. Modify `src/admin/server.ts`, `src/admin/main.ts`, `docker-compose.yml` (unscrypted environment: `UNSCRYPTED_COLLECTOR_URL=${UNSCRYPTED_COLLECTOR_URL:-}`), `.env.example`.

**Interfaces:**

```ts
export const PANELS = ["machine", "network", "storage", "disks", "projects", "notices"] as const;
export interface ControlRoomDeps { url: string; tokenFile: string; settingsFile: string; fetchImpl?: typeof fetch }
export function loadHidden(file: string): string[]
export function saveHidden(file: string, hidden: unknown): string[]   // throws UserError for an unknown panel
export function fetchOverview(d: ControlRoomDeps): Promise<unknown>   // throws UserError: not set up, unreachable, refused
```
Routes, all behind the session: `GET /control-room` (page; unsigned goes to sign-in with `?next=`, as `/dash-settings` does), `GET /api/control-room` returns `{ overview, hidden }`, `PUT /api/control-room/hidden` body `{ hidden: string[] }` (CSRF as for every change).

- [ ] **Step 1: Failing test**

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import { tempDir } from "../helpers/tmp";
import { loadHidden, saveHidden, fetchOverview } from "../../src/admin/controlRoom";

const dir = tempDir("unscr-cr-");
const tokenFile = path.join(dir, "token");
fs.writeFileSync(tokenFile, "t\n");

test("hidden panels are saved and unknown ones refused", () => {
  const file = path.join(dir, "control-room.json");
  assert.deepEqual(loadHidden(file), []);
  saveHidden(file, ["disks"]);
  assert.deepEqual(loadHidden(file), ["disks"]);
  assert.throws(() => saveHidden(file, ["nope"]), /isn't a panel/);
});

test("says why the collector can't be read", async () => {
  const d = { url: "", tokenFile, settingsFile: "" };
  await assert.rejects(fetchOverview(d), /isn't set up/);
  await assert.rejects(fetchOverview({ ...d, url: "http://c", fetchImpl: (async () => { throw new Error("refused"); }) as any }), /couldn't be reached/);
  await assert.rejects(fetchOverview({ ...d, url: "http://c", fetchImpl: (async () => ({ ok: false, status: 401 })) as any }), /answered 401/);
  assert.deepEqual(await fetchOverview({ ...d, url: "http://c", fetchImpl: (async () => ({ ok: true, json: async () => ({ a: 1 }) })) as any }), { a: 1 });
});
```

- [ ] **Step 2:** run. Expected: FAIL.
- [ ] **Step 3: Implement `controlRoom.ts`**

```ts
import * as fs from "fs";
import { UserError } from "../shared/errors";

export const PANELS = ["machine", "network", "storage", "disks", "projects", "notices"] as const;
export interface ControlRoomDeps { url: string; tokenFile: string; settingsFile: string; fetchImpl?: typeof fetch }

export function loadHidden(file: string): string[] {
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  return (JSON.parse(text) as { hidden?: string[] }).hidden ?? [];
}

export function saveHidden(file: string, hidden: unknown): string[] {
  const attempted = "Save the control room panels";
  if (!Array.isArray(hidden) || hidden.some((h) => !(PANELS as readonly string[]).includes(h)))
    throw new UserError({ attempted, happened: "That list has something that isn't a panel.", changed: "Nothing.", next: "Reload the page and try again." });
  fs.writeFileSync(file + ".tmp", JSON.stringify({ hidden }));
  fs.renameSync(file + ".tmp", file);
  return hidden as string[];
}

export async function fetchOverview(d: ControlRoomDeps): Promise<unknown> {
  const fail = (happened: string, next: string) =>
    new UserError({ attempted: "Read the control room", happened, changed: "Nothing.", next }, 503);
  if (!d.url) throw fail("The collector isn't set up on this install.", "Set COMPOSE_PROFILES=collector and UNSCRYPTED_COLLECTOR_URL in .env (see .env.example).");
  let token: string;
  try { token = fs.readFileSync(d.tokenFile, "utf8").trim(); }
  catch (e) { throw fail(`The collector token can't be read (${(e as Error).message}).`, "Put it in secrets/collector_token."); }
  let res: Response;
  try { res = await (d.fetchImpl ?? fetch)(`${d.url}/v1/overview`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) }); }
  catch (e) { throw fail(`The collector couldn't be reached (${(e as Error).message}).`, "Check `docker logs` for the collector."); }
  if (!res.ok) throw fail(`The collector answered ${res.status}.`, "Check that both services use the same token.");
  return res.json();
}
```

If `fetch`/`Response` fail to typecheck under `lib: ES2021`, follow what `src/admin/constructicon.ts` does for its `fetchImpl`.

- [ ] **Step 4: Wire `server.ts`.** Add `controlRoom?: ControlRoomDeps` to `AdminDeps`. Add `"/control-room.js": "control-room.js"` and `"/control-room.css": "control-room.css"` to `STATIC`. Add the `/control-room` page branch beside `DASH_SETTINGS_PATH` (same shape, file `control-room.html`), and after the CSRF check:

```ts
      if (url.pathname === "/api/control-room" && method === "GET") {
        attempted = "Read the control room";
        return json(res, 200, { overview: await fetchOverview(room), hidden: loadHidden(room.settingsFile) });
      }
```

and the `PUT /api/control-room/hidden` branch using the file's existing JSON body reader, returning `{ hidden: saveHidden(...) }`. In `main.ts` pass `controlRoom: { url: process.env.UNSCRYPTED_COLLECTOR_URL || "", tokenFile: "/run/secrets/collector_token", settingsFile: "/data/control-room.json" }`, where `room` is `d.controlRoom` with those values as the default. Add to `dashSettings.test.ts`'s server a test that `GET /api/control-room` without a cookie is 401 and with one is 503 "isn't set up".

- [ ] **Step 5:** `npm test && npm run typecheck`, commit `feat: control room routes behind the admin sign-in (#128)`.

### Task 7: The page

**Files:** Create `web/admin/control-room.html`, `web/admin/control-room.js`, `web/admin/control-room.css`. Modify `web/admin/index.html` (a "Control room" link beside the dashboard settings link).

**Interfaces:** Consumes `GET /api/session` (`csrf`), `GET /api/control-room`, `PUT /api/control-room/hidden`.

- [ ] **Step 1: `control-room.html`**

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__</title>
<link rel="stylesheet" href="/control-room.css">
<script type="module" src="/control-room.js"></script>
</head>
<body>
<main>
  <p class="head"><a href="/">Back</a><h1>Control room</h1><span id="age" role="status">Reading…</span></p>
  <div id="error" class="panel bad" hidden></div>
  <div id="alarm" class="panel bad" hidden></div>
  <div class="grid" id="panels"></div>
  <details class="panel"><summary>Panels</summary><div id="toggles"></div></details>
</main>
</body>
</html>
```

- [ ] **Step 2: `control-room.css`**: take the `<style>` rules of the mock for `.panel`, `h2`, `.grid`, `.wide`, `.row`, `.meter`, `.gauges`, `.spark`, `.disks`, `.disk`, `.ctr`, `.dot`, using the colour variables of `web/admin/style.css` (`--ok`, `--warn`, `--bad`, `--panel`, `--line`, `--muted`) so light and dark both work.

- [ ] **Step 3: `control-room.js`**. All server text goes in with `textContent`, never `innerHTML`.

```js
const $ = (s) => document.querySelector(s);
const el = (tag, cls, ...kids) => { const n = document.createElement(tag); if (cls) n.className = cls; n.append(...kids.filter((k) => k !== null)); return n; };
const row = (a, b) => el("div", "row", el("span", "", a), el("span", "", b));
const dot = (s) => el("span", `dot ${s === "ok" ? "" : s}`);
const when = (ms) => (ms ? new Date(ms).toLocaleString() : "never");
const gb = (b) => (b === null ? "?" : `${(b / 1e9).toFixed(b > 1e10 ? 0 : 1)} GB`);
const last = (a) => (a.length ? a[a.length - 1] : null);
const spark = (data) => {
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg"), line = document.createElementNS(ns, "polyline");
  const max = Math.max(1, ...data);
  svg.setAttribute("class", "spark"); svg.setAttribute("viewBox", "0 0 60 60"); svg.setAttribute("preserveAspectRatio", "none");
  line.setAttribute("points", data.map((v, i) => `${i},${58 - (v / max) * 54}`).join(" "));
  svg.append(line); return svg;
};

const panels = {
  machine: ["Machine", "machine", (m) => [row("CPU", `${last(m.cpu)}%`), spark(m.cpu), row("CPU temperature", `${last(m.cpuTemp)} °C`),
    row("Memory free", `${gb(last(m.memFree))} of ${gb(m.memTotal)}`), row("Up", `${Math.floor(m.uptime / 86400)} days`)]],
  network: ["Network", "machine", (m) => m.netIn.length ? [row("In", `${(last(m.netIn) / 1000).toFixed(1)} Mbit/s`), spark(m.netIn),
    row("Out", `${(last(m.netOut) / 1000).toFixed(1)} Mbit/s`), spark(m.netOut)] : [el("p", "", "No network interface is set (UNSCRYPTED_NAS_IFACE).")]],
  storage: ["Storage", "storage", (s) => [
    ...s.pools.flatMap((p) => { const bar = el("div", "meter", el("i")); bar.firstChild.style.width = `${(p.allocated / p.size) * 100}%`;
      return [row(el("span", "", dot(p.healthy ? "ok" : "bad"), p.name), `${Math.round((p.allocated / p.size) * 100)}% full`), bar,
        row("Last scrub", `${when(p.scrubEnded)}, ${p.scrubErrors ?? "?"} errors`)]; }),
    ...s.copies.map((c) => row(`Copy ${c.name}`, `${c.state.toLowerCase()}, ${when(c.at)}`))]],
  disks: ["Disks", "disks", (d) => [el("div", "disks", ...d.map((k) => el("div", `disk ${k.state}`, el("b", "", dot(k.state), k.tail ? `…${k.tail}` : k.device),
    el("div", "", k.error ?? `${k.temperature ?? "?"} °C`), el("div", "", k.unreadable ? `${k.unreadable} unreadable sectors` : k.moved ? `${k.moved} moved sectors` : "no bad sectors"),
    el("small", "", k.selfTest ?? "no self-test yet"))))]],
  projects: ["Projects", "projects", (list) => list.map((p) => el("div", "project", el("h3", "", p.name), ...p.containers.map((c) =>
    el("div", "ctr", el("span", "", dot(c.state === "running" && c.health !== "unhealthy" ? "ok" : "bad"), c.name),
      el("small", "", c.state === "running" ? `${c.image} · up since ${when(Date.parse(c.startedAt))} · ${c.restarts} restarts · CPU ${c.cpu ?? "?"}% · ${gb(c.memory)}` : c.state),
      ...c.errors.map((e) => el("code", "", e))))))],
  notices: ["Alerts and updates", "notices", (n) => [...(n.updateAvailable ? [row("A NAS update is waiting", "")] : []),
    ...n.alerts.map((a) => row(el("span", "", dot(a.level === "INFO" || a.level === "NOTICE" ? "ok" : "bad"), a.text), when(a.at))),
    ...(n.alerts.length ? [] : [el("p", "", "No alerts.")])]],
};

let hidden = [], csrf = "";

function draw({ overview: o }) {
  const shown = [];
  for (const [key, [title, source, body]] of Object.entries(panels)) {
    if (hidden.includes(key)) continue;
    const s = o[source];
    const box = el("section", `panel ${key === "disks" || key === "projects" || key === "notices" ? "wide" : ""}`, el("h2", "", title));
    if (s === null) box.append(el("p", "", "The NAS connection isn't set up (UNSCRYPTED_NAS_URL)."));
    else {
      if (s.error) box.append(el("p", "warnline", `Couldn't refresh: ${s.error}`));
      box.append(el("small", "", `read ${when(s.at)}`));
      if (s.value !== null) box.append(...body(s.value));
    }
    shown.push(box);
  }
  $("#panels").replaceChildren(...shown);
  $("#alarm").replaceChildren(...o.problems.map((p) => el("div", "", dot(p.level), p.text)));
  $("#alarm").hidden = o.problems.length === 0;
}

async function api(url, options) {
  const res = await fetch(url, options);
  const body = await res.json();
  if (res.status === 401) location.href = "/?next=%2Fcontrol-room#/login";
  if (!res.ok) throw new Error(`${body.error.happened} ${body.error.next}`);
  return body;
}

let lastGood = null;
async function refresh() {
  try {
    const data = await api("/api/control-room");
    hidden = data.hidden; lastGood = data; draw(data);
    $("#error").hidden = true; $("#age").textContent = `Read ${new Date().toLocaleTimeString()}`;
  } catch (e) {
    $("#error").textContent = e.message; $("#error").hidden = false;
    $("#age").textContent = lastGood ? "Showing old figures" : "Nothing to show";
  }
  setTimeout(refresh, 10_000);
}

function toggles() {
  $("#toggles").replaceChildren(...Object.entries(panels).map(([key, [title]]) => {
    const box = el("input"); box.type = "checkbox"; box.checked = !hidden.includes(key);
    box.addEventListener("change", async () => {
      const next = box.checked ? hidden.filter((h) => h !== key) : [...hidden, key];
      try {
        hidden = (await api("/api/control-room/hidden", { method: "PUT", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ hidden: next }) })).hidden;
        if (lastGood) draw(lastGood);
      } catch (e) { box.checked = !box.checked; $("#error").textContent = e.message; $("#error").hidden = false; }
    });
    return el("label", "", box, ` ${title}`);
  }));
}

csrf = (await api("/api/session")).csrf;
await refresh();
toggles();
```

Add `.warnline { color: var(--warn) }`, `code { display:block; overflow-wrap:anywhere }` to the CSS.

- [ ] **Step 4:** `npm test` (the web encoding test covers new web files), commit `feat: control room page (#128)`.

### Task 8: Test install, live

- [ ] **Step 1:** On the test install create `config/collector.json` (its containers and disk devices), `secrets/collector_token`, and `secrets/nas_key` (copy of the read-only key, mode 600); set `COMPOSE_PROFILES=collector`, `UNSCRYPTED_COLLECTOR_PORT=8196`, `UNSCRYPTED_COLLECTOR_URL=http://127.0.0.1:8196` and the three NAS variables in its `.env`.
- [ ] **Step 2:** Deploy the branch to the test install only.
- [ ] **Step 3:** Check `docker logs` of the test collector; call `/v1/overview` with the token and confirm every source has `"error": null`, every listed disk has a `tail`, and the container cannot write to a disk (`docker exec <collector> sh -c 'dd if=/dev/null of=/dev/sda count=0'` must be refused).
- [ ] **Step 4:** Sign in to the test admin page, open `/control-room`, compare two figures against the NAS's own UI, hide a panel that has a problem and confirm the alarm stays.
- [ ] **Step 5:** Update the trial file with anything learned, push, open the PR.

---

## Built 2026-12-14: differences and live results

- The NAS key lives in `secrets-collector/nas_key`, not `secrets/`, so the main container never sees it.
- Damaged hidden-panel files and failed saves return a plain error instead of a bare 500.
- Test install: every source read without error; writes to the disks are refused from the collector; the main container has no NAS key; the admin container reaches the collector as its app user.
- The page script ran against the live reply in a stand-in DOM. Not yet seen in a real browser.
- Open: the alarm banner lists every NAS alert, which is long on a NAS with many.

