/** The open dashboard's view of the speed meter (#128). It holds no token: figures only. */
export type WallSpeed =
  | { setUp: false }
  | { setUp: true; error: string }
  | { setUp: true; online: boolean | null; testing: boolean; down: number | null; up: number | null; at: number | null; failed: boolean };

export async function readSpeed(o: { url: string; fetchImpl?: typeof fetch }): Promise<WallSpeed> {
  if (!o.url) return { setUp: false };
  try {
    const res = await (o.fetchImpl ?? fetch)(`${o.url}/v1/speed`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { setUp: true, error: `the collector answered ${res.status}` };
    const s = (await res.json()) as { online: boolean | null; testing: boolean; down: number | null; up: number | null; at: number | null; failed: boolean };
    return { setUp: true, online: s.online, testing: s.testing, down: s.down, up: s.up, at: s.at, failed: Boolean(s.failed) };
  } catch (e) { return { setUp: true, error: (e as Error).message }; }
}

/** Ask the collector for a test now. Returns null when it started, or why it didn't. */
export async function startSpeed(o: { url: string; fetchImpl?: typeof fetch }): Promise<string | null> {
  if (!o.url) return "The speed meter isn't set up.";
  try {
    const res = await (o.fetchImpl ?? fetch)(`${o.url}/v1/speed/test`, { method: "POST", signal: AbortSignal.timeout(5000) });
    if (res.ok) return null;
    const body = (await res.json().catch(() => null)) as { error?: { happened?: string } } | null;
    return body?.error?.happened ?? `The collector answered ${res.status}.`;
  } catch (e) { return `The collector couldn't be reached: ${(e as Error).message}`; }
}
