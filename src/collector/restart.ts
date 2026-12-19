/** The collector's one action (#128): restart a listed container, watch it come back, keep a record. */
import * as fs from "fs";
import { DockerGet } from "./docker";

export interface Restart {
  container: string; by: string; at: number;
  state: "restarting" | "ok" | "failed"; detail: string | null; doneAt: number | null;
}
export interface RestartOptions {
  file: string; allowed: string[];
  post: DockerGet; get: DockerGet;
  now?: () => number; sleep?: (ms: number) => Promise<void>;
}

const KEEP = 20;
const WAIT_MS = 3 * 60_000;

export class Restarter {
  private records: Restart[] = [];
  private readonly running = new Set<Promise<void>>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly o: RestartOptions) {
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    let saved: Restart[] = [];
    try { saved = JSON.parse(fs.readFileSync(o.file, "utf8")) as Restart[]; }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`restart log ${o.file} can't be read, starting a new one: ${(e as Error).message}`);
    }
    this.records = saved.map((r) => (r.state === "restarting"
      ? { ...r, state: "failed" as const, detail: "The collector stopped before it saw this finish. Check the container.", doneAt: this.now() } : r));
  }

  list(): Restart[] { return this.records; }

  /** Starts a restart and returns at once: null if it began, otherwise why not. */
  request(container: string, by: string): string | null {
    if (!this.o.allowed.includes(container)) return `"${container}" isn't in the collector's list of projects.`;
    if (this.records.some((r) => r.container === container && r.state === "restarting")) return `${container} is already restarting.`;
    const record: Restart = { container, by, at: this.now(), state: "restarting", detail: null, doneAt: null };
    const next = [record, ...this.records].slice(0, KEEP);
    // Written first: a restart that can't be recorded doesn't happen.
    try { this.save(next); } catch (e) { return `The restart log couldn't be written (${(e as Error).message}).`; }
    this.records = next;
    console.log(`restart: ${container}, asked by ${by}`);
    const job: Promise<void> = this.run(container)
      .then((detail) => this.finish(record, "ok", detail), (e: Error) => this.finish(record, "failed", e.message))
      .finally(() => this.running.delete(job));
    this.running.add(job);
    return null;
  }

  /** For tests: resolves when nothing is being restarted. */
  async settled(): Promise<void> { await Promise.all(this.running); }

  private async run(container: string): Promise<string> {
    const base = `/containers/${encodeURIComponent(container)}`;
    const reply = await this.o.post(`${base}/restart`);
    if (reply.status !== 204) {
      let why = reply.body;
      try { why = (JSON.parse(reply.body) as { message?: string }).message ?? why; } catch { /* not JSON: show it as it came */ }
      throw new Error(`Docker answered ${reply.status}: ${why.slice(0, 200)}`);
    }
    const deadline = this.now() + WAIT_MS;
    for (;;) {
      const r = await this.o.get(`${base}/json`);
      if (r.status !== 200) throw new Error(`Docker answered ${r.status} when asked how it is.`);
      const state = (JSON.parse(r.body) as { State: { Running: boolean; Health?: { Status: string } } }).State;
      const health = state.Health?.Status;
      if (state.Running && !health) return "It is running again (it has no health check).";
      if (state.Running && health === "healthy") return "It came back healthy.";
      if (health === "unhealthy") throw new Error("It restarted but reports unhealthy. Look at its recent errors.");
      if (this.now() >= deadline) throw new Error(`It did not come back within 3 minutes (now ${state.Running ? health : "stopped"}).`);
      await this.sleep(2000);
    }
  }

  private finish(record: Restart, state: "ok" | "failed", detail: string): void {
    Object.assign(record, { state, detail, doneAt: this.now() });
    console.log(`restart: ${record.container} ${state}: ${detail}`);
    try { this.save(this.records); } catch (e) { console.warn(`restart log couldn't be written: ${(e as Error).message}`); }
  }

  private save(records: Restart[]): void {
    fs.writeFileSync(this.o.file + ".tmp", JSON.stringify(records));
    fs.renameSync(this.o.file + ".tmp", this.o.file);
  }
}
