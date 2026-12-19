/** Everything the control room shows in one reply, plus the list of what is wrong (for the alarm banner). */
import { Snapshot } from "./reading";
import { ProjectState } from "./docker";
import { Disk } from "./disks";
import { SpeedState } from "./speed";
import { Machine, Notices, Storage } from "./nasRead";
import { Restart } from "./restart";

/** A null source means the NAS connection isn't set up. */
export interface Overview {
  projects: Snapshot<ProjectState[]>; machine: Snapshot<Machine> | null; storage: Snapshot<Storage> | null;
  notices: Snapshot<Notices> | null; disks: Snapshot<Disk[]>;
  speed: Snapshot<SpeedState>; problems: Problem[]; restarts: Restart[];
}
export interface Problem { level: "bad" | "warn"; panel: "speed" | "machine" | "storage" | "disks" | "projects" | "notices"; text: string }

export function findProblems(o: Omit<Overview, "problems" | "restarts">): Problem[] {
  const out: Problem[] = [];
  const add = (level: Problem["level"], panel: Problem["panel"], text: string) => out.push({ level, panel, text });
  for (const [panel, label, s] of [["projects", "Projects", o.projects], ["machine", "Machine figures", o.machine],
    ["storage", "Storage", o.storage], ["notices", "NAS alerts", o.notices], ["disks", "Disks", o.disks]] as const) {
    if (s?.error) add("warn", panel, `${label} can't be read: ${s.error}`);
  }
  for (const p of o.storage?.value?.pools ?? []) {
    if (!p.healthy) add("bad", "storage", `Pool ${p.name} is not healthy.`);
    else if (p.allocated / p.size > 0.85) add("warn", "storage", `Pool ${p.name} is over 85% full.`);
  }
  for (const d of o.disks.value ?? []) {
    if (d.state !== "ok") add(d.state, "disks", d.error ?? `Disk …${d.tail} ${d.state === "bad" ? "is failing" : "needs watching"}.`);
  }
  for (const p of o.projects.value ?? []) {
    for (const c of p.containers) {
      if (c.state !== "running") add("bad", "projects", `${p.name}: ${c.name} is ${c.state}.`);
      else if (c.health === "unhealthy") add("bad", "projects", `${p.name}: ${c.name} is unhealthy.`);
    }
  }
  for (const a of o.notices?.value?.alerts ?? []) {
    if (["EMERGENCY", "ALERT", "CRITICAL", "ERROR"].includes(a.level)) add("bad", "notices", a.text);
  }
  const sp = o.speed.value;
  if (sp?.online === false) add("bad", "speed", "No internet.");
  else if (sp?.failure) add("warn", "speed", `Speed test failed: ${sp.failure.why}`);
  return out.sort((a, b) => (a.level === b.level ? 0 : a.level === "bad" ? -1 : 1));
}
