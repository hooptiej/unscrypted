/** One source's last value, its age, and why the latest read failed. Reads only when asked. */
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
