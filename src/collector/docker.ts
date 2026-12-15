import * as http from "http";
import { Project } from "./config";
import { maskSecrets } from "../util";

export interface ContainerState {
  name: string; state: "running" | "stopped" | "missing"; health: string | null;
  startedAt: string | null; restarts: number | null; image: string | null;
  cpu: number | null; memory: number | null; errors: string[];
}
export interface ProjectState { name: string; containers: ContainerState[] }
export type DockerGet = (path: string) => Promise<{ status: number; body: string }>;

export function socketGet(socketPath: string): DockerGet {
  return (path) => new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path, timeout: 10_000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { body += d; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("timeout", () => req.destroy(new Error("Docker did not answer within 10 s")));
    req.on("error", (e) => reject(new Error(`Couldn't ask Docker (${e.message})`)));
  });
}

export function socketPost(socketPath: string): DockerGet {
  return (path) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path, method: "POST", timeout: 90_000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { body += d; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("timeout", () => req.destroy(new Error("Docker did not answer within 90 s")));
    req.on("error", (e) => reject(new Error(`Couldn't ask Docker (${e.message})`)));
    req.end();
  });
}

function usage(s: any): { cpu: number | null; memory: number | null } {
  const used = s.cpu_stats?.cpu_usage?.total_usage - s.precpu_stats?.cpu_usage?.total_usage;
  const all = s.cpu_stats?.system_cpu_usage - s.precpu_stats?.system_cpu_usage;
  const cpu = all > 0 && used >= 0 ? Math.round((used / all) * (s.cpu_stats.online_cpus ?? 1) * 1000) / 10 : null;
  const m = s.memory_stats?.usage;
  return { cpu, memory: typeof m === "number" ? m - (s.memory_stats.stats?.inactive_file ?? 0) : null };
}

/** Docker prefixes each log chunk with an 8-byte header unless the container has a terminal. */
function errorLines(body: string): string[] {
  return body.split("\n").map((l) => l.replace(/^[\x00-\x02]\x00\x00\x00[\s\S]{4}/, ""))
    .filter((l) => /\b(error|fatal|exception|traceback)\b/i.test(l))
    .slice(-3).map((l) => maskSecrets(l).slice(0, 200));
}

async function ok(path: string, name: string, get: DockerGet): Promise<string> {
  const r = await get(path);
  if (r.status !== 200) throw new Error(`Docker answered ${r.status} for "${name}"`);
  return r.body;
}

async function one(name: string, get: DockerGet): Promise<ContainerState> {
  const r = await get(`/containers/${encodeURIComponent(name)}/json`);
  if (r.status === 404) return { name, state: "missing", health: null, startedAt: null, restarts: null, image: null, cpu: null, memory: null, errors: [] };
  if (r.status !== 200) throw new Error(`Docker answered ${r.status} for "${name}"`);
  const c = JSON.parse(r.body);
  const found: ContainerState = { name, state: c.State.Running ? "running" : "stopped", health: c.State.Health?.Status ?? null,
    startedAt: c.State.StartedAt ?? null, restarts: c.RestartCount ?? null, image: c.Config?.Image ?? null,
    cpu: null, memory: null, errors: [] };
  if (!c.State.Running) return found;
  const base = `/containers/${encodeURIComponent(name)}`;
  const [stats, logs] = await Promise.all([
    ok(`${base}/stats?stream=false`, name, get), ok(`${base}/logs?stdout=1&stderr=1&tail=200`, name, get),
  ]);
  return { ...found, ...usage(JSON.parse(stats)), errors: errorLines(logs) };
}

export function readProjects(projects: Project[], get: DockerGet): Promise<ProjectState[]> {
  return Promise.all(projects.map(async (p) => ({ name: p.name, containers: await Promise.all(p.containers.map((c) => one(c, get))) })));
}
