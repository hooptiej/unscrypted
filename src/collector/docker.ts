import * as http from "http";
import { Project } from "./config";

export interface ContainerState {
  name: string; state: "running" | "stopped" | "missing"; health: string | null;
  startedAt: string | null; restarts: number | null; image: string | null;
}
export interface ProjectState { name: string; containers: ContainerState[] }
export type DockerGet = (path: string) => Promise<{ status: number; body: string }>;

export function socketGet(socketPath: string): DockerGet {
  return (path) => new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path, timeout: 5000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { body += d; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("timeout", () => req.destroy(new Error("Docker did not answer within 5 s")));
    req.on("error", (e) => reject(new Error(`Couldn't ask Docker (${e.message})`)));
  });
}

async function one(name: string, get: DockerGet): Promise<ContainerState> {
  const r = await get(`/containers/${encodeURIComponent(name)}/json`);
  if (r.status === 404) return { name, state: "missing", health: null, startedAt: null, restarts: null, image: null };
  if (r.status !== 200) throw new Error(`Docker answered ${r.status} for "${name}"`);
  const c = JSON.parse(r.body);
  return { name, state: c.State.Running ? "running" : "stopped", health: c.State.Health?.Status ?? null,
    startedAt: c.State.StartedAt ?? null, restarts: c.RestartCount ?? null, image: c.Config?.Image ?? null };
}

export function readProjects(projects: Project[], get: DockerGet): Promise<ProjectState[]> {
  return Promise.all(projects.map(async (p) => ({ name: p.name, containers: await Promise.all(p.containers.map((c) => one(c, get))) })));
}
