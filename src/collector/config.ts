import { UserError } from "../shared/errors";

export interface Project { name: string; containers: string[] }

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function bad(happened: string): UserError {
  return new UserError({ attempted: "Read the collector's project list", happened, changed: "Nothing.",
    next: "Fix collector.json, then restart the collector." });
}

export function parseConfig(text: string): Project[] {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) { throw bad(`collector.json isn't valid JSON (${(e as Error).message}).`); }
  const list = (raw as { projects?: unknown })?.projects;
  if (!Array.isArray(list)) throw bad('collector.json needs a "projects" list.');
  return list.map((p: { name?: unknown; containers?: unknown }) => {
    if (typeof p?.name !== "string" || !p.name) throw bad("A project has no name.");
    if (!Array.isArray(p.containers) || p.containers.length === 0) throw bad(`Project "${p.name}" lists no containers.`);
    for (const c of p.containers) if (typeof c !== "string" || !NAME.test(c)) throw bad(`"${String(c)}" isn't a container name.`);
    return { name: p.name, containers: p.containers as string[] };
  });
}

export function parseDisks(text: string): string[] {
  const list = (JSON.parse(text) as { disks?: unknown }).disks ?? [];
  if (!Array.isArray(list)) throw bad('"disks" must be a list.');
  for (const d of list) {
    if (typeof d !== "string" || !/^\/dev\/(sd[a-z]+|nvme\d+n\d+)$/.test(d)) throw bad(`"${String(d)}" isn't a disk.`);
  }
  return list as string[];
}
