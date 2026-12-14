/** Decides when to test, watches the connection, keeps a day of results (#128). */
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
