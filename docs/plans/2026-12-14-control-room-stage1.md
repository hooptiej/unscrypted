# Control Room, Stage 1 (trial and collector core) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove every data source can be read from a container, and ship a collector that reports the state of configured project containers.

**Architecture:** A second process from the same image (`node dist/collector/main.js`) in its own compose service, reachable on loopback only, token required. It alone mounts the Docker socket. Readings carry their age and failure reason.

**Tech Stack:** Node 22, TypeScript (CommonJS), `node:http`, `node:test` via `tsx`. No new dependencies.

**Spec:** `docs/specs/2026-12-14-control-room-design.md` (issue #128)

**Later plans (written after Task 1's results):** stage 2 = TrueNAS, disk and per-container CPU, memory, version and log sources, plus the control room page; stage 3 = speed test, wall speedometer and slider; stage 4 = restart.

## Global Constraints

- The repo is public: no host addresses, disk serials or private project names in code, tests or docs.
- Images and dependencies pinned; never `:latest`. Nothing house-specific baked in.
- Never fail silently: every failure says what was attempted, what happened, what changed and what to do next (`UserError` in `src/shared/errors.ts`).
- The collector listens on loopback only (published port), requires a bearer token, and in this stage only reads.
- Work on branch `claude/control-room-128`. `npm test` and `npm run typecheck` pass before each commit.

## File Structure

- `src/collector/config.ts`: load and check the project list.
- `src/collector/reading.ts`: cache one source's last value, age and failure.
- `src/collector/docker.ts`: read container state over the Docker socket.
- `src/collector/server.ts`: token check and `GET /v1/projects`.
- `src/collector/main.ts`: wire env vars to the above.
- `test/collector/*.test.ts`: one file per unit.

---

### Task 1: Trial the data sources (throwaway, nothing merged)

**Files:** Create: `docs/specs/2026-12-14-control-room-trial.md` (results only).

Run on the server. Keep no images, containers or scripts afterwards. Do not paste serials, addresses or keys into the results file.

- [ ] **Step 1: Docker state from a bridge-network container**

```bash
sudo docker run --rm -v /var/run/docker.sock:/var/run/docker.sock node:22.11.0-bookworm-slim \
  node -e "require('http').get({socketPath:'/var/run/docker.sock',path:'/containers/json?all=1'},r=>{let b='';r.on('data',d=>b+=d);r.on('end',()=>console.log(r.statusCode,JSON.parse(b).length))})"
```
Expected: `200` and the container count.

- [ ] **Step 2: Disk health from a container** (repeat for one spinning disk and one NVMe)

```bash
sudo docker run --rm --cap-add SYS_RAWIO --cap-add SYS_ADMIN --device /dev/sda --device /dev/nvme0 debian:bookworm-slim \
  sh -c 'apt-get update -qq && apt-get install -y -qq smartmontools >/dev/null && smartctl -j -A -l selftest /dev/sda | head -40; smartctl -j -A /dev/nvme0 | head -40'
```
Expected: JSON with temperature and sector counts. Record which capabilities were actually needed by removing `SYS_ADMIN` and retrying.

- [ ] **Step 3: TrueNAS API with a read-only key**

The owner creates a read-only API key in the TrueNAS UI and saves it in a file on the server, mode 600. Use HTTPS only: TrueNAS revokes a key sent over plain HTTP.

```bash
for p in pool alert replication update/check_available; do
  curl -sk -o /dev/null -w "$p %{http_code}\n" -H "Authorization: Bearer $(cat "$KEYFILE")" "https://$NAS/api/v2.0/$p"
done
curl -sk -H "Authorization: Bearer $(cat "$KEYFILE")" -H 'Content-Type: application/json' \
  -d '{"graphs":[{"name":"cpu"},{"name":"memory"},{"name":"cputemp"}]}' "https://$NAS/api/v2.0/reporting/netdata_get_data" | head -c 600
```
Expected: `200` for each (`update/check_available` may need POST; record it) and CPU samples. The REST API is deprecated, so also record the matching JSON-RPC method names.

- [ ] **Step 4: Speed test**

```bash
curl -s -o /dev/null -w "down %{speed_download} B/s\n" "https://speed.cloudflare.com/__down?bytes=50000000"
head -c 20000000 /dev/zero | curl -s -o /dev/null -w "up %{speed_upload} B/s\n" --data-binary @- "https://speed.cloudflare.com/__up"
```
Run three times. Expected: figures within about 15% of each other and near the line's known speed.

- [ ] **Step 5: Write the results file** with works / doesn't work and the capability or method needed for each source, then commit.

```bash
git add docs/specs/2026-12-14-control-room-trial.md
git commit -m "docs: control room data source trial (#128)"
```

### Task 2: Project list config

**Files:** Create: `src/collector/config.ts`, `test/collector/config.test.ts`

**Interfaces:** Produces `interface Project { name: string; containers: string[] }` and `parseConfig(text: string): Project[]`, which throws `UserError`.

- [ ] **Step 1: Failing test**

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConfig } from "../../src/collector/config";

test("reads projects and their containers", () => {
  assert.deepEqual(parseConfig('{"projects":[{"name":"app","containers":["app","app-test"]}]}'),
    [{ name: "app", containers: ["app", "app-test"] }]);
});

test("says what is wrong with a bad file", () => {
  assert.throws(() => parseConfig("{"), /isn't valid JSON/);
  assert.throws(() => parseConfig('{"projects":[{"name":"app","containers":[]}]}'), /"app" lists no containers/);
  assert.throws(() => parseConfig('{"projects":[{"name":"a","containers":["x y"]}]}'), /"x y" isn't a container name/);
});
```

- [ ] **Step 2: Run** `npx tsx --test test/collector/config.test.ts`. Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

```ts
import { UserError } from "../shared/errors";

export interface Project { name: string; containers: string[] }

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function bad(happened: string): UserError {
  return new UserError({ attempted: "Read the collector's project list", happened, changed: "Nothing.",
    next: "Fix collector.json, then restart the collector." });
}

export function parseConfig(text: string): Project[] {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) { throw bad(`collector.json isn't valid JSON (${(e as Error).message}).`); }
  const list = (raw as { projects?: unknown })?.projects;
  if (!Array.isArray(list)) throw bad('collector.json needs a "projects" list.');
  return list.map((p: { name?: unknown; containers?: unknown }) => {
    if (typeof p?.name !== "string" || !p.name) throw bad("A project has no name.");
    if (!Array.isArray(p.containers) || p.containers.length === 0) throw bad(`Project "${p.name}" lists no containers.`);
    for (const c of p.containers) if (typeof c !== "string" || !NAME.test(c)) throw bad(`"${String(c)}" isn't a container name.`);
    return { name: p.name, containers: p.containers as string[] };
  });
}
```

- [ ] **Step 4: Run** the test again. Expected: PASS.
- [ ] **Step 5: Commit** `git add src/collector/config.ts test/collector/config.test.ts && git commit -m "feat: collector project list (#128)"`

### Task 3: A reading that knows its age

**Files:** Create: `src/collector/reading.ts`, `test/collector/reading.test.ts`

**Interfaces:** Produces `interface Snapshot<T> { value: T | null; at: number | null; error: string | null }` and `class Reading<T>` with `constructor(read: () => Promise<T>, maxAgeMs: number, now?: () => number)` and `get(): Promise<Snapshot<T>>`. Reads happen only when asked, so nothing is polled while no page is open.

- [ ] **Step 1: Failing test**

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { Reading } from "../../src/collector/reading";

test("reuses a fresh value, re-reads an old one, and keeps the old value with the reason on failure", async () => {
  let t = 1000, calls = 0, fail = false;
  const r = new Reading(async () => { if (fail) throw new Error("socket gone"); return ++calls; }, 10, () => t);
  assert.deepEqual(await r.get(), { value: 1, at: 1000, error: null });
  t = 1005; assert.equal((await r.get()).value, 1);
  t = 1020; fail = true;
  assert.deepEqual(await r.get(), { value: 1, at: 1000, error: "socket gone" });
});

test("two askers share one read", async () => {
  let calls = 0;
  const r = new Reading(async () => ++calls, 10, () => 0);
  await Promise.all([r.get(), r.get()]);
  assert.equal(calls, 1);
});
```

- [ ] **Step 2: Run** `npx tsx --test test/collector/reading.test.ts`. Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

```ts
export interface Snapshot<T> { value: T | null; at: number | null; error: string | null }

export class Reading<T> {
  private snap: Snapshot<T> = { value: null, at: null, error: null };
  private tried: number | null = null;
  private running: Promise<Snapshot<T>> | null = null;

  constructor(private readonly read: () => Promise<T>, private readonly maxAgeMs: number,
    private readonly now: () => number = Date.now) {}

  get(): Promise<Snapshot<T>> {
    if (this.running) return this.running;
    if (this.tried !== null && this.now() - this.tried < this.maxAgeMs) return Promise.resolve(this.snap);
    this.tried = this.now();
    this.running = this.read()
      .then((value) => (this.snap = { value, at: this.now(), error: null }))
      .catch((e: Error) => (this.snap = { ...this.snap, error: e.message }))
      .finally(() => { this.running = null; });
    return this.running;
  }
}
```

- [ ] **Step 4: Run** the test again. Expected: PASS.
- [ ] **Step 5: Commit** `git add src/collector/reading.ts test/collector/reading.test.ts && git commit -m "feat: collector readings carry age and failure (#128)"`

### Task 4: Container state

**Files:** Create: `src/collector/docker.ts`, `test/collector/docker.test.ts`

**Interfaces:**
- Consumes: `Project` from Task 2.
- Produces: `type DockerGet = (path: string) => Promise<{ status: number; body: string }>`, `socketGet(socketPath: string): DockerGet`, `readProjects(projects: Project[], get: DockerGet): Promise<ProjectState[]>`, with `ProjectState { name: string; containers: ContainerState[] }` and `ContainerState { name: string; state: "running" | "stopped" | "missing"; health: string | null; startedAt: string | null; restarts: number | null; image: string | null }`.

- [ ] **Step 1: Failing test**

```ts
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
```

- [ ] **Step 2: Run** `npx tsx --test test/collector/docker.test.ts`. Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

```ts
import * as http from "http";
import { Project } from "./config";

export interface ContainerState {
  name: string; state: "running" | "stopped" | "missing"; health: string | null;
  startedAt: string | null; restarts: number | null; image: string | null;
}
export interface ProjectState { name: string; containers: ContainerState[] }
export type DockerGet = (path: string) => Promise<{ status: number; body: string }>;

export function socketGet(socketPath: string): DockerGet {
  return (path) => new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path, timeout: 5000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { body += d; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("timeout", () => req.destroy(new Error("Docker did not answer within 5 s")));
    req.on("error", (e) => reject(new Error(`Couldn't ask Docker (${e.message})`)));
  });
}

async function one(name: string, get: DockerGet): Promise<ContainerState> {
  const r = await get(`/containers/${encodeURIComponent(name)}/json`);
  if (r.status === 404) return { name, state: "missing", health: null, startedAt: null, restarts: null, image: null };
  if (r.status !== 200) throw new Error(`Docker answered ${r.status} for "${name}"`);
  const c = JSON.parse(r.body);
  return { name, state: c.State.Running ? "running" : "stopped", health: c.State.Health?.Status ?? null,
    startedAt: c.State.StartedAt ?? null, restarts: c.RestartCount ?? null, image: c.Config?.Image ?? null };
}

export function readProjects(projects: Project[], get: DockerGet): Promise<ProjectState[]> {
  return Promise.all(projects.map(async (p) => ({ name: p.name, containers: await Promise.all(p.containers.map((c) => one(c, get))) })));
}
```

- [ ] **Step 4: Run** the test again. Expected: PASS.
- [ ] **Step 5: Commit** `git add src/collector/docker.ts test/collector/docker.test.ts && git commit -m "feat: collector reads container state (#128)"`

### Task 5: Serve it, and deploy it on the test install

**Files:** Create: `src/collector/server.ts`, `src/collector/main.ts`, `test/collector/server.test.ts`, `collector.example.json`. Modify: `docker-compose.yml` (new service), `.env.example`, `.gitignore` (`secrets/` is already ignored; add `config/collector.json` if `config/` is not).

**Interfaces:**
- Consumes: `parseConfig`, `Reading`, `readProjects`, `socketGet`.
- Produces: `createServer(token: string, projects: Reading<ProjectState[]>): http.Server`; `GET /v1/projects` with `Authorization: Bearer <token>` returns `Snapshot<ProjectState[]>`.

- [ ] **Step 1: Failing test**

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { AddressInfo } from "net";
import { createServer } from "../../src/collector/server";
import { Reading } from "../../src/collector/reading";

test("needs the token and returns the reading", async (t) => {
  const server = createServer("secret-token", new Reading(async () => [{ name: "app", containers: [] }], 10, () => 5));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/projects`;
  const no = await fetch(url);
  assert.equal(no.status, 401);
  assert.match((await no.json() as any).error.happened, /token/);
  const yes = await fetch(url, { headers: { authorization: "Bearer secret-token" } });
  assert.deepEqual(await yes.json(), { value: [{ name: "app", containers: [] }], at: 5, error: null });
});
```

- [ ] **Step 2: Run** `npx tsx --test test/collector/server.test.ts`. Expected: FAIL, module not found. If `fetch` is not typed, use `http.get` in the test as the existing `test/helpers` do.

- [ ] **Step 3: Implement `server.ts`**

```ts
import * as http from "http";
import * as crypto from "crypto";
import { Reading } from "./reading";
import { ProjectState } from "./docker";

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

const fail = (attempted: string, happened: string, next: string) => ({ error: { attempted, happened, changed: "Nothing.", next } });

export function createServer(token: string, projects: Reading<ProjectState[]>): http.Server {
  const hash = (s: string) => crypto.createHash("sha256").update(s).digest();
  const want = hash(`Bearer ${token}`);
  return http.createServer((req, res) => {
    if (!crypto.timingSafeEqual(hash(req.headers.authorization ?? ""), want))
      return send(res, 401, fail("Ask the collector", "The token is missing or wrong.", "Check secrets/collector_token on both services."));
    if (req.method !== "GET" || req.url !== "/v1/projects")
      return send(res, 404, fail("Ask the collector", "It has no such page.", "Use GET /v1/projects."));
    projects.get().then((s) => send(res, 200, s))
      .catch((e: Error) => send(res, 500, fail("Read the projects", e.message, "Look at the collector's log.")));
  });
}
```

- [ ] **Step 4: Implement `main.ts`**

```ts
import * as fs from "fs";
import { parseConfig } from "./config";
import { Reading } from "./reading";
import { readProjects, socketGet } from "./docker";
import { createServer } from "./server";

function need(file: string, what: string): string {
  let text: string;
  try { text = fs.readFileSync(file, "utf8").trim(); }
  catch (e) { throw new Error(`Collector can't start: ${what} at ${file} can't be read (${(e as Error).message}).`); }
  if (!text) throw new Error(`Collector can't start: ${what} at ${file} is empty.`);
  return text;
}

const token = need(process.env.UNSCRYPTED_COLLECTOR_TOKEN_FILE || "/run/secrets/collector_token", "the token file");
const projects = parseConfig(need(process.env.UNSCRYPTED_COLLECTOR_CONFIG || "/config/collector.json", "the project list"));
const get = socketGet(process.env.UNSCRYPTED_DOCKER_SOCKET || "/var/run/docker.sock");
const port = Number(process.env.UNSCRYPTED_COLLECTOR_PORT ?? 8191);

createServer(token, new Reading(() => readProjects(projects, get), 10_000))
  .listen(port, "0.0.0.0", () => console.log(`collector listening on port ${port} (${projects.length} projects)`));
```

- [ ] **Step 5: Add the compose service** under `services:` in `docker-compose.yml`. It is off unless `.env` sets `COMPOSE_PROFILES=collector`.

```yaml
  collector:
    profiles: ["collector"]
    image: "unscrypted:${UNSCRYPTED_VERSION:?set UNSCRYPTED_VERSION to a release (e.g. 0.1.15) in .env}"
    container_name: unscrypted-collector
    restart: unless-stopped
    # Root, because the Docker socket is root-owned. This is why it is a separate service.
    entrypoint: ["node", "dist/collector/main.js"]
    user: "0:0"
    healthcheck:
      disable: true
    ports:
      - "127.0.0.1:${UNSCRYPTED_COLLECTOR_PORT:-8191}:8191"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ./config/collector.json:/config/collector.json:ro
      - ./secrets/collector_token:/run/secrets/collector_token:ro
```

Check `docker-compose.test.yml` for the test install's `container_name` override and add `unscrypted-test-collector` there.

`collector.example.json`:

```json
{ "projects": [ { "name": "unscrypted", "containers": ["unscrypted"] } ] }
```

Add to `.env.example`:

```
# Optional control room collector: COMPOSE_PROFILES=collector turns it on.
# Needs config/collector.json (see collector.example.json) and secrets/collector_token.
#UNSCRYPTED_COLLECTOR_PORT=8191
```

- [ ] **Step 6: Run** `npm test && npm run typecheck`. Expected: all pass.
- [ ] **Step 7: Live check on the test install.** Create the token file and `collector.json` there, use a free port, deploy the branch, then:

```bash
curl -s -H "Authorization: Bearer $(cat secrets/collector_token)" http://127.0.0.1:$PORT/v1/projects
```
Expected: the listed containers with `"state":"running"`. Without the header: 401.

- [ ] **Step 8: Commit** `git add src/collector test/collector docker-compose.yml docker-compose.test.yml collector.example.json .env.example && git commit -m "feat: collector serves project state on loopback (#128)"`
