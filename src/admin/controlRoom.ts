/** The admin pane's side of the control room (#128): which panels are hidden, and asking the collector. */
import * as fs from "fs";
import { UserError } from "../shared/errors";

export const PANELS = ["speed", "machine", "network", "storage", "disks", "projects", "notices"] as const;
export interface ControlRoomDeps { url: string; tokenFile: string; settingsFile: string; fetchImpl?: typeof fetch }

export function loadHidden(file: string): string[] {
  try {
    return (JSON.parse(fs.readFileSync(file, "utf8")) as { hidden?: string[] }).hidden ?? [];
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new UserError({ attempted: "Read the hidden control room panels", happened: `${file} isn't readable (${(e as Error).message}).`,
      changed: "Nothing.", next: "Delete that file on the host; every panel then shows again." }, 500);
  }
}

export function saveHidden(file: string, hidden: unknown): string[] {
  const attempted = "Save the control room panels";
  if (!Array.isArray(hidden) || hidden.some((h) => !(PANELS as readonly string[]).includes(h))) {
    throw new UserError({ attempted, happened: "That list has something that isn't a panel.", changed: "Nothing.", next: "Reload the page and try again." }, 400);
  }
  try {
    fs.writeFileSync(file + ".tmp", JSON.stringify({ hidden }));
    fs.renameSync(file + ".tmp", file);
  } catch (e) {
    throw new UserError({ attempted, happened: `${file} couldn't be written (${(e as Error).message}).`, changed: "Nothing was saved.",
      next: "Check that ./data on the host is writable by the container." }, 500);
  }
  return hidden as string[];
}

async function collector(d: ControlRoomDeps, attempted: string, route: string, init: RequestInit): Promise<Response> {
  const fail = (happened: string, next: string) => new UserError({ attempted, happened, changed: "Nothing.", next }, 503);
  if (!d.url) throw fail("The collector isn't set up on this install.", "Set COMPOSE_PROFILES=collector and UNSCRYPTED_COLLECTOR_URL in .env (see .env.example).");
  let token: string;
  try { token = fs.readFileSync(d.tokenFile, "utf8").trim(); }
  catch (e) { throw fail(`The collector token can't be read (${(e as Error).message}).`, "Put it in secrets/collector_token and restart."); }
  try {
    return await (d.fetchImpl ?? fetch)(`${d.url}${route}`, { ...init, headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
  } catch (e) { throw fail(`The collector couldn't be reached (${(e as Error).message}).`, "Check `docker logs` for the collector."); }
}

export async function fetchOverview(d: ControlRoomDeps): Promise<unknown> {
  const attempted = "Read the control room";
  const fail = (happened: string, next: string) =>
    new UserError({ attempted, happened, changed: "Nothing.", next }, 503);
  const res = await collector(d, attempted, "/v1/overview", {});
  if (!res.ok) throw fail(`The collector answered ${res.status}.`, "Check that both services use the same token, then look at the collector's log.");
  try { return await res.json(); }
  catch (e) { throw fail(`The collector's answer couldn't be read (${(e as Error).message}).`, "Check that both services run the same version."); }
}

export async function askRestart(d: ControlRoomDeps, container: unknown, by: string): Promise<{ started: string }> {
  const attempted = "Restart a container";
  if (typeof container !== "string" || !container) {
    throw new UserError({ attempted, happened: "No container was named.", changed: "Nothing.", next: "Reload the page and try again." }, 400);
  }
  const res = await collector(d, attempted, "/v1/restart", { method: "POST", body: JSON.stringify({ container, by }) });
  if (res.status !== 202) {
    let said: { happened?: string; next?: string } = {};
    try { said = ((await res.json()) as { error?: typeof said }).error ?? {}; } catch { /* no readable reason: the status is reported */ }
    throw new UserError({ attempted, happened: said.happened ?? `The collector answered ${res.status}.`, changed: "Nothing.",
      next: said.next ?? "Check that both services run the same version." }, res.status === 409 ? 409 : 503);
  }
  return { started: container };
}
