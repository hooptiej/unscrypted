/** The speed test tool: run it, keep only the figures (#128). */
import { execFile } from "child_process";
import * as fs from "fs";
import { rootCertificates } from "tls";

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

/** What the open wall may see: figures only, no failure detail and no history. */
export function summary(s: SpeedState) {
  return { online: s.online, testing: s.testing, down: s.last?.down ?? null, up: s.last?.up ?? null, at: s.last?.at ?? null, failed: Boolean(s.failure) };
}
