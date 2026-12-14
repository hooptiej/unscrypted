/** Turns NAS API replies into the few figures the control room shows. Times are ms since 1970. */
import { NasCall } from "./rpc";

export interface Pool { name: string; status: string; healthy: boolean; size: number; allocated: number; scrubEnded: number | null; scrubErrors: number | null }
export interface Alert { level: string; text: string; at: number | null }
export interface Copy { name: string; state: string; at: number | null }
export interface Storage { pools: Pool[]; copies: Copy[] }
export interface Notices { alerts: Alert[]; updateAvailable: boolean }
/** Series hold the last hour as at most 60 points; network figures are kbit/s. */
export interface Machine { uptime: number; memTotal: number; memFree: number[]; cpu: number[]; cpuTemp: number[]; netIn: number[]; netOut: number[] }

const ms = (d: unknown): number | null =>
  (d && typeof (d as { $date?: unknown }).$date === "number" ? (d as { $date: number }).$date : null);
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
