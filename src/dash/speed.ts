/** The open dashboard's view of the speed meter (#128): figures only, never the collector's details. */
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
