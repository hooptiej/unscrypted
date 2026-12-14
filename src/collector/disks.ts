/** Disk health from smartctl. Only the last four characters of a serial number leave this file. */
import { execFile } from "child_process";

export interface Disk {
  device: string; tail: string; model: string; temperature: number | null; moved: number | null;
  unreadable: number | null; selfTest: string | null; state: "ok" | "warn" | "bad"; error: string | null;
}

const blank = (device: string) => ({ device, tail: "", model: "", temperature: null, moved: null, unreadable: null, selfTest: null });

export function parseSmart(device: string, json: string): Disk {
  const j = JSON.parse(json);
  if (!j.serial_number) {
    const why = j.smartctl?.messages?.map((m: { string: string }) => m.string).join("; ") || "smartctl gave no disk details";
    return { ...blank(device), state: "warn", error: `Couldn't read ${device}: ${why}` };
  }
  const raw = (id: number): number | null =>
    j.ata_smart_attributes?.table?.find((a: { id: number }) => a.id === id)?.raw?.value ?? null;
  const nvme = j.nvme_smart_health_information_log;
  const test = j.ata_smart_self_test_log?.standard?.table?.[0]?.status;
  const moved = raw(5);
  const unreadable: number | null = nvme ? nvme.media_errors : raw(197);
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

export function readDisks(devices: string[], run: (device: string) => Promise<string> = smartctl): Promise<Disk[]> {
  return Promise.all(devices.map((d) => run(d).then((out) => parseSmart(d, out))
    .catch((e: Error): Disk => ({ ...blank(d), state: "warn", error: `Couldn't read ${d}: ${e.message}` }))));
}
