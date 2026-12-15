# Control Room, Stage 3 (internet speed meter) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A speedometer on the wall dashboard, fed by scheduled speed tests, with a how-often slider in the dashboard settings and a speed panel in the control room.

**Architecture:** The collector runs `librespeed-cli` on a schedule it owns, watches the connection, and keeps 24 hours of results. It reads the how-often setting from the dashboard's settings file (read-only). The open dashboard server relays only the speed summary.

**Tech Stack:** Node 22, TypeScript, librespeed-cli 1.0.15 (pinned, checksummed), `node:test` via `tsx`.

**Spec:** `docs/specs/2026-12-14-control-room-design.md`. Engine chosen by trial: LibreSpeed (issue #128). Cloudflare's endpoint refused requests after a few runs; LibreSpeed against a fixed nearby server held within 5% over eight runs.

## Global Constraints

- Public repo: no host addresses, line speeds, chosen server ids or private names in code, tests or docs.
- Never fail silently: the wall always says which state it is in.
- One test at a time. Telemetry off. The client address in the tool's output is dropped.
- The open dashboard gets speed figures only, no token and nothing else from the collector.
- Branch `claude/control-room-stage3`; `npm test` and `npm run typecheck` pass before each commit.

## Shared types (`src/collector/speed.ts`)

```ts
export interface Result { at: number; down: number; up: number; ping: number }        // Mbit/s, ms
export interface SpeedState {
  online: boolean | null;        // null until the first connection check
  testing: boolean;
  last: Result | null;
  failure: { at: number; why: string } | null;   // cleared by the next good test
  history: Result[];             // last 24 h
  everyMinutes: number;          // 0 = only after the connection returns
}
export const INTERVALS = [10, 15, 30, 60, 180, 360, 720, 1440, 0] as const;
export const DEFAULT_EVERY = 360;
```

---

### Task 1: The engine

**Files:** Create `src/collector/speed.ts`, `test/collector/speed.test.ts`.

**Interfaces:** Produces the shared types, `parseResult(json: string, at: number): Result`, `runTest(server: string): Promise<string>`.

- [ ] **Step 1: Failing test**

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseResult } from "../../src/collector/speed";

test("keeps the figures and drops everything else", () => {
  const r = parseResult(JSON.stringify([{ download: 471.83, upload: 24.62, ping: 40.87, client: { ip: "192.0.2.1" } }]), 7);
  assert.deepEqual(r, { at: 7, down: 471.8, up: 24.6, ping: 40.9 });
});

test("an answer without figures is a failure, not a zero", () => {
  assert.throws(() => parseResult("[]", 0), /no result/);
  assert.throws(() => parseResult("oops", 0), /couldn't be read/);
});
```

- [ ] **Step 2:** `npx tsx --test test/collector/speed.test.ts`; expected FAIL.
- [ ] **Step 3: Implement** the types above and:

```ts
import { execFile } from "child_process";
import * as fs from "fs";
import { rootCertificates } from "tls";

export function parseResult(json: string, at: number): Result {
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { throw new Error("The speed test's answer couldn't be read."); }
  const r = (Array.isArray(raw) ? raw[0] : raw) as { download?: number; upload?: number; ping?: number } | undefined;
  if (!r || typeof r.download !== "number" || typeof r.upload !== "number" || r.download <= 0) throw new Error("The speed test gave no result.");
  const one = (n: number) => Math.round(n * 10) / 10;
  return { at, down: one(r.download), up: one(r.upload), ping: one(r.ping ?? 0) };
}

/** The slim base image has no certificate list, so hand the tool Node's own. */
export function runTest(server: string): Promise<string> {
  const ca = "/tmp/speed-ca.pem";
  fs.writeFileSync(ca, rootCertificates.join("\n"));
  const args = ["--json", "--duration", "10", "--concurrent", "8", "--telemetry-level", "disabled", ...(server ? ["--server", server] : [])];
  return new Promise((resolve, reject) => {
    execFile("librespeed-cli", args, { timeout: 90_000, env: { ...process.env, SSL_CERT_FILE: ca } },
      (err, out, errOut) => (err ? reject(new Error(errOut.trim().split("\n").pop() || err.message)) : resolve(out)));
  });
}
```

- [ ] **Step 4:** pass, typecheck, commit `feat: collector speed test engine (#128)`.

### Task 2: The schedule

**Files:** Create `src/collector/speedKeeper.ts`, `test/collector/speedKeeper.test.ts`.

**Interfaces:** Produces

```ts
export interface KeeperDeps { run: () => Promise<string>; probe: () => Promise<boolean>; everyMinutes: () => number; file: string; now?: () => number }
export class SpeedKeeper { constructor(d: KeeperDeps); state(): SpeedState; tick(): Promise<void> }
```
`tick()` is called every 15 s. A test is due when online and not testing, and either: the connection returned and has held 60 s; or `everyMinutes > 0` and that long has passed since the last attempt (or there was none and the keeper has run 60 s).

- [ ] **Step 1: Failing tests**

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "path";
import { tempDir } from "../helpers/tmp";
import { SpeedKeeper } from "../../src/collector/speedKeeper";

const make = (every: number) => {
  const c = { t: 1_000_000, up: true, runs: 0, fail: false };
  const file = path.join(tempDir("unscr-speed-"), "speed.json");
  const keeper = new SpeedKeeper({ file, now: () => c.t, probe: async () => c.up, everyMinutes: () => every,
    run: async () => { c.runs++; if (c.fail) throw new Error("boom"); return '[{"download":100,"upload":10,"ping":5}]'; } });
  const after = async (seconds: number) => { c.t += seconds * 1000; await keeper.tick(); };
  return { c, keeper, after, file };
};

test("first test after a minute, then on the interval", async () => {
  const { c, keeper, after } = make(10);
  await after(0); await after(30); assert.equal(c.runs, 0);
  await after(31); assert.equal(c.runs, 1); assert.equal(keeper.state().last!.down, 100);
  await after(599); assert.equal(c.runs, 1);
  await after(2); assert.equal(c.runs, 2);
});

test("'only after connection changes' tests once the line is back and steady", async () => {
  const { c, keeper, after } = make(0);
  await after(0); await after(3600); assert.equal(c.runs, 0);
  c.up = false; await after(15); assert.equal(keeper.state().online, false);
  c.up = true; await after(15); await after(30); assert.equal(c.runs, 0);
  await after(31); assert.equal(c.runs, 1);
});

test("a failure is kept until a good test, and history survives a restart", async () => {
  const { c, keeper, after, file } = make(10);
  await after(0); await after(61);
  c.fail = true; await after(601);
  assert.match(keeper.state().failure!.why, /boom/);
  assert.equal(keeper.state().last!.down, 100);
  const again = new SpeedKeeper({ file, now: () => c.t, probe: async () => true, everyMinutes: () => 10, run: async () => "[]" });
  assert.equal(again.state().history.length, 1);
});
```

- [ ] **Step 2:** expected FAIL.
- [ ] **Step 3: Implement**

```ts
import * as fs from "fs";
import { parseResult, Result, SpeedState } from "./speed";

export interface KeeperDeps { run: () => Promise<string>; probe: () => Promise<boolean>; everyMinutes: () => number; file: string; now?: () => number }

export class SpeedKeeper {
  private readonly now: () => number;
  private readonly started: number;
  private online: boolean | null = null;
  private backAt: number | null = null;
  private testing = false;
  private tried: number | null = null;
  private last: Result | null = null;
  private history: Result[] = [];
  private failure: SpeedState["failure"] = null;

  constructor(private readonly d: KeeperDeps) {
    this.now = d.now ?? Date.now;
    this.started = this.now();
    try {
      const saved = JSON.parse(fs.readFileSync(d.file, "utf8"));
      this.history = saved.history ?? []; this.last = saved.last ?? null; this.tried = this.last?.at ?? null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`speed history unreadable, starting empty: ${(e as Error).message}`);
    }
  }

  state(): SpeedState {
    return { online: this.online, testing: this.testing, last: this.last, failure: this.failure, history: this.history, everyMinutes: this.d.everyMinutes() };
  }

  async tick(): Promise<void> {
    const up = await this.d.probe();
    if (up && this.online === false) this.backAt = this.now();
    if (!up) this.backAt = null;
    this.online = up;
    if (!up || this.testing) return;
    const every = this.d.everyMinutes() * 60_000;
    const returned = this.backAt !== null && this.now() - this.backAt >= 60_000;
    const scheduled = every > 0 && (this.tried === null ? this.now() - this.started >= 60_000 : this.now() - this.tried >= every);
    if (returned || scheduled) await this.test();
  }

  private async test(): Promise<void> {
    this.testing = true; this.backAt = null; this.tried = this.now();
    try {
      const r = parseResult(await this.d.run(), this.now());
      this.last = r; this.failure = null;
      this.history = [...this.history, r].filter((h) => r.at - h.at < 86_400_000);
      fs.writeFileSync(this.d.file + ".tmp", JSON.stringify({ last: r, history: this.history }));
      fs.renameSync(this.d.file + ".tmp", this.d.file);
    } catch (e) {
      this.failure = { at: this.now(), why: (e as Error).message };
      console.warn(`speed test: ${this.failure.why}`);
    } finally { this.testing = false; }
  }
}
```

- [ ] **Step 4:** pass, typecheck, commit `feat: collector speed schedule (#128)`.

### Task 3: Collector wiring and image

**Files:** Modify `src/collector/main.ts`, `server.ts`, `overview.ts` and their tests; `Dockerfile`, `docker-compose.yml`, `.env.example`, `.gitignore`, `.dockerignore`.

**Interfaces:** `createServer(token, read, speed: () => SpeedState)` adds `GET /v1/speed`. `Overview` gains `speed: Snapshot<SpeedState>`. `Problem.panel` gains `"speed"`.

- [ ] **Step 1: Failing tests.** In `server.test.ts` pass a stub third argument and assert `GET /v1/speed` returns it with the token and 401 without. In `overview.test.ts` add `speed: snap({ online: false, failure: null })` and assert the problems contain `["bad", "No internet."]`; with `{ online: true, failure: { why: "boom" } }`, `["warn", "Speed test failed: boom"]`. Add `speed` to `base`.
- [ ] **Step 2:** expected FAIL.
- [ ] **Step 3: Implement.** In `findProblems`:

```ts
  const sp = o.speed.value;
  if (sp?.online === false) add("bad", "speed", "No internet.");
  else if (sp?.failure) add("warn", "speed", `Speed test failed: ${sp.failure.why}`);
```

In `main.ts`:

```ts
import * as net from "net";

const settingsFile = process.env.UNSCRYPTED_SPEED_SETTINGS || "/dash/settings.json";
function everyMinutes(): number {
  try {
    const v = JSON.parse(fs.readFileSync(settingsFile, "utf8")).speed?.everyMinutes;
    return (INTERVALS as readonly number[]).includes(v) ? v : DEFAULT_EVERY;
  } catch { return DEFAULT_EVERY; }   // no settings saved yet; the settings page reports a bad file itself
}
const reach = (host: string) => new Promise<boolean>((resolve) => {
  const s = net.connect({ host, port: 443, timeout: 4000 });
  const end = (ok: boolean) => { s.destroy(); resolve(ok); };
  s.on("connect", () => end(true)).on("timeout", () => end(false)).on("error", () => end(false));
});
const probe = async () => (await Promise.all(["1.1.1.1", "8.8.8.8"].map(reach))).includes(true);
const keeper = new SpeedKeeper({ file: "/state/speed.json", everyMinutes, probe, run: () => runTest(process.env.UNSCRYPTED_SPEED_SERVER || "") });
const tick = () => void keeper.tick().catch((e: Error) => console.warn(`speed: ${e.message}`)).finally(() => setTimeout(tick, 15_000));
tick();
```

and in `read()` add `speed: { value: keeper.state(), at: Date.now(), error: null }`; pass `() => keeper.state()` to `createServer`.

`Dockerfile`, beside the go2rtc block:

```dockerfile
ARG LIBRESPEED_VERSION=1.0.15
ARG LIBRESPEED_SHA256=78c94e6e9cdd69bc4c3fb393ef12a132363a0e9b3f725c5cfd193de5b66e11de
ADD --checksum=sha256:${LIBRESPEED_SHA256} \
    https://github.com/librespeed/speedtest-cli/releases/download/v${LIBRESPEED_VERSION}/librespeed-cli_${LIBRESPEED_VERSION}_linux_amd64.tar.gz /tmp/librespeed.tgz
RUN tar -xzf /tmp/librespeed.tgz -C /usr/local/bin librespeed-cli && rm /tmp/librespeed.tgz \
    && librespeed-cli --version
```

`docker-compose.yml`, collector: volumes `./data-collector:/state` and `./data/dash:/dash:ro`; environment `UNSCRYPTED_SPEED_SERVER=${UNSCRYPTED_SPEED_SERVER:-}`. Add `data-collector/` to both ignore files. `.env.example`:

```
# Speed tests use a LibreSpeed server; empty picks one each time. A fixed nearby one reads steadier
# (ids: docker exec <collector> librespeed-cli --list).
#UNSCRYPTED_SPEED_SERVER=
```

- [ ] **Step 4:** pass, typecheck, commit `feat: collector runs and serves speed tests (#128)`.

### Task 4: The slider

**Files:** Modify `src/dash/settings.ts`, `web/admin/dash-settings.html`, `web/admin/dash-settings.js`, `test/admin/dashSettings.test.ts`.

**Interfaces:** `DashSettings.speed: { everyMinutes: number; planMbit: number }` (`planMbit` 0 = scale the dial to the best result).

- [ ] **Step 1: Failing test**

```ts
test("speed settings are saved and odd values refused", async () => {
  const s = await login();
  assert.equal((await put({ speed: { everyMinutes: 60, planMbit: 300 } }, s)).status, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")).speed, { everyMinutes: 60, planMbit: 300 });
  assert.equal((await put({ speed: { everyMinutes: 7, planMbit: 300 } }, s)).status, 400);
  assert.equal((await put({ speed: { everyMinutes: 60, planMbit: -1 } }, s)).status, 400);
});
```

- [ ] **Step 2:** expected FAIL.
- [ ] **Step 3: Implement.** In `settings.ts`: add the field, `speed: { everyMinutes: 360, planMbit: 0 }` to `DEFAULTS`, `speed: { ...d.speed, ...(raw.speed ?? {}) }` in `loadSettings`, and in `applySettingsEdit`:

```ts
  if ("speed" in edit) {
    const every = Number(edit.speed?.everyMinutes), plan = Number(edit.speed?.planMbit ?? 0);
    if (!(INTERVALS as readonly number[]).includes(every)) throw bad("Speed test how often", "isn't one of the slider's steps");
    if (!Number.isFinite(plan) || plan < 0 || plan > 100_000) throw bad("Line speed", "must be 0 (automatic) or a number of Mbit/s");
    s.speed = { everyMinutes: every, planMbit: Math.round(plan) };
  }
```

(`INTERVALS` imported from `../collector/speed`.) In the settings page add an "Internet speed" section: `<input type="range" id="speedEvery" min="0" max="8" step="1">`, a label under it, and `<input type="number" id="speedPlan" min="0">`. In the script:

```js
const STEPS = [10, 15, 30, 60, 180, 360, 720, 1440, 0];
const STEP_NAMES = ["every 10 minutes", "every 15 minutes", "every 30 minutes", "every hour", "every 3 hours", "every 6 hours", "every 12 hours", "once a day", "only after the connection comes back"];
function speedNote() {
  const i = Number($("speedEvery").value), plan = Number($("speedPlan").value);
  const perDay = STEPS[i] && plan ? ` About ${Math.ceil((1440 / STEPS[i]) * plan * 1.05 * 10 / 8 / 1000)} GB of data a day.` : "";
  $("speedNote").textContent = `Tests ${STEP_NAMES[i]}.${perDay}`;
}
```

Fill from `s.speed` in `render`, send `speed: { everyMinutes: STEPS[$("speedEvery").value], planMbit: Number($("speedPlan").value) }` with the other fields, call `speedNote` on `input` from both controls.

- [ ] **Step 4:** pass, typecheck, commit `feat: speed test slider in the dashboard settings (#128)`.

### Task 5: The wall speedometer

**Files:** Create `src/dash/speed.ts`, `test/dash/speed.test.ts`. Modify `src/dash/server.ts`, `src/dash/main.ts`, `src/dash/runtime.ts` (add `speedPlan: s.speed.planMbit` to `publicConfig`), `web/dash/index.html`, `app.js`, `style.css`.

**Interfaces:** `readSpeed(o: { url: string; tokenFile: string; fetchImpl?: typeof fetch }): Promise<WallSpeed>` where `WallSpeed = { setUp: false } | { setUp: true; error: string } | { setUp: true; online; testing; down; up; at; failed: boolean }`. `GET /api/speed` on the dash server.

- [ ] **Step 1: Failing test**

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import { tempDir } from "../helpers/tmp";
import { readSpeed } from "../../src/dash/speed";

const tokenFile = path.join(tempDir("unscr-ws-"), "t");
fs.writeFileSync(tokenFile, "t\n");

test("says when it isn't set up or can't be reached", async () => {
  assert.deepEqual(await readSpeed({ url: "", tokenFile }), { setUp: false });
  const down = await readSpeed({ url: "http://c", tokenFile, fetchImpl: (async () => { throw new Error("refused"); }) as unknown as typeof fetch });
  assert.match((down as { error: string }).error, /refused/);
});

test("passes on only the figures", async () => {
  const body = { online: true, testing: false, last: { at: 5, down: 90, up: 9, ping: 3 }, failure: { why: "secret detail" }, history: [1] };
  const r = await readSpeed({ url: "http://c", tokenFile, fetchImpl: (async () => ({ ok: true, json: async () => body })) as unknown as typeof fetch });
  assert.deepEqual(r, { setUp: true, online: true, testing: false, down: 90, up: 9, at: 5, failed: true });
});
```

- [ ] **Step 2:** expected FAIL.
- [ ] **Step 3: Implement** `src/dash/speed.ts`:

```ts
import * as fs from "fs";
export type WallSpeed =
  | { setUp: false }
  | { setUp: true; error: string }
  | { setUp: true; online: boolean | null; testing: boolean; down: number | null; up: number | null; at: number | null; failed: boolean };

export async function readSpeed(o: { url: string; tokenFile: string; fetchImpl?: typeof fetch }): Promise<WallSpeed> {
  if (!o.url) return { setUp: false };
  try {
    const token = fs.readFileSync(o.tokenFile, "utf8").trim();
    const res = await (o.fetchImpl ?? fetch)(`${o.url}/v1/speed`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { setUp: true, error: `the collector answered ${res.status}` };
    const s = (await res.json()) as { online: boolean | null; testing: boolean; last: { at: number; down: number; up: number } | null; failure: unknown };
    return { setUp: true, online: s.online, testing: s.testing, down: s.last?.down ?? null, up: s.last?.up ?? null, at: s.last?.at ?? null, failed: Boolean(s.failure) };
  } catch (e) { return { setUp: true, error: (e as Error).message }; }
}
```

Add `speed?: () => Promise<unknown>` to `DashDeps`, and beside `/api/state`: `if (url.pathname === "/api/speed") return json(res, 200, d.speed ? await d.speed() : { setUp: false });`. In `main.ts` pass `speed: () => readSpeed({ url: process.env.UNSCRYPTED_COLLECTOR_URL || "", tokenFile: "/run/secrets/collector_token" })`.

Page: after `#svc` add `<div class="speed" id="speed"></div>` and make `.right` `grid-template-rows:auto auto auto 1fr`. In `app.js`:

```js
let speedPlan = 0;   // set from /api/config
function drawSpeed(s) {
  const box = document.getElementById("speed");
  const say = !s.setUp ? "Speed meter not set up" : s.error ? `Speed meter unreachable: ${s.error}`
    : s.online === false ? "No internet" : s.testing ? "Testing…" : s.down === null ? (s.failed ? "Speed test failed" : "Not tested yet") : "";
  const max = speedPlan || Math.max(100, Math.ceil((s.down || 0) / 100) * 100);
  const part = say && s.down === null ? 0 : Math.min(1, (s.down || 0) / max);
  const angle = Math.PI * (1 - part), x = 100 + 70 * Math.cos(angle), y = 100 - 70 * Math.sin(angle);
  box.classList.toggle("bad", s.online === false);
  box.innerHTML = `<svg viewBox="0 0 200 110"><path class="arc" d="M20 100 A80 80 0 0 1 180 100"/><line x1="100" y1="100" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}"/></svg>`;
  const big = document.createElement("div"), small = document.createElement("div");
  big.className = "v"; big.textContent = say || `${Math.round(s.down)} Mbit/s`;
  small.className = "mute";
  small.textContent = s.down === null || !s.at ? "" : `up ${Math.round(s.up)} · ${new Date(s.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}${s.failed ? " · last test failed" : ""}`;
  box.append(big, small);
}
async function pollSpeed() {
  try {
    const r = await fetch("/api/speed", { cache: "no-store" });
    if (!r.ok) throw new Error(`it answered ${r.status}`);
    drawSpeed(await r.json());
  } catch (e) { drawSpeed({ setUp: true, error: e.message, down: null }); }
  setTimeout(pollSpeed, 10_000);
}
```

Call `pollSpeed()` after the first config load and set `speedPlan = cfg.speedPlan || 0` where the config is applied. `style.css`:

```css
.speed{text-align:center;font-size:calc(30*var(--u))}
.speed svg{width:60%;display:block;margin:0 auto}
.speed .arc{fill:none;stroke:#3f4a28;stroke-width:12}
.speed line{stroke:#a3b83f;stroke-width:5;stroke-linecap:round}
.speed.bad{color:#d9a441}
```

- [ ] **Step 4:** pass, `node --input-type=module --check < web/dash/app.js`, commit `feat: speedometer on the wall dashboard (#128)`.

### Task 6: Control room panel

**Files:** Modify `src/admin/controlRoom.ts` (add `"speed"` to `PANELS`), `web/admin/control-room.js`.

- [ ] **Step 1:** add to `panels`, before `machine`:

```js
  speed: { title: "Internet speed", source: "speed", body: (s) => [
    row("Connection", s.online === false ? "down" : s.testing ? "testing…" : "up"),
    ...(s.last ? [row("Down", `${s.last.down} Mbit/s`), row("Up", `${s.last.up} Mbit/s`), row("Ping", `${s.last.ping} ms`), row("Tested", when(s.last.at)),
      spark(s.history.map((h) => h.down))] : [el("p", "", "Not tested yet.")]),
    ...(s.failure ? [el("p", "warnline", `Last test failed: ${s.failure.why}`)] : [])] },
```

- [ ] **Step 2:** `npm test && npm run typecheck`; commit `feat: speed panel in the control room (#128)`.

### Task 7: Test install, live

- [ ] **Step 1:** On the test install set `UNSCRYPTED_SPEED_SERVER` to the chosen nearby server, `mkdir data-collector`, deploy the branch (prod untouched).
- [ ] **Step 2:** Within 2 minutes `/api/speed` on the test dashboard shows figures; compare with the line's plan speed.
- [ ] **Step 3:** Set the slider in test settings and confirm the collector's `everyMinutes` follows. Leave test on "only after the connection comes back" so it doesn't compete with prod.
- [ ] **Step 4:** The owner looks at the wall layout on the test dashboard before anything is merged.
