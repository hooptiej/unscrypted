import * as fs from "fs";
import * as net from "net";
import { parseConfig, parseDisks } from "./config";
import { readDisks } from "./disks";
import { nasCall } from "./nas";
import { readMachine, readNotices, readStorage } from "./nasRead";
import { findProblems, Overview } from "./overview";
import { DEFAULT_EVERY, INTERVALS, runTest } from "./speed";
import { SpeedKeeper } from "./speedKeeper";
import { Reading } from "./reading";
import { readProjects, socketGet, socketPost } from "./docker";
import { Restarter } from "./restart";
import { createServer } from "./server";

function need(file: string, what: string): string {
  let text: string;
  try { text = fs.readFileSync(file, "utf8").trim(); }
  catch (e) { throw new Error(`Collector can't start: ${what} at ${file} can't be read (${(e as Error).message}).`); }
  if (!text) throw new Error(`Collector can't start: ${what} at ${file} is empty.`);
  return text;
}

const token = need(process.env.UNSCRYPTED_COLLECTOR_TOKEN_FILE || "/run/secrets/collector_token", "the token file");
const list = need(process.env.UNSCRYPTED_COLLECTOR_CONFIG || "/config/collector.json", "the project list");
const projectList = parseConfig(list), diskList = parseDisks(list);   // a bad file stops the start, loudly
const socket = process.env.UNSCRYPTED_DOCKER_SOCKET || "/var/run/docker.sock";
const get = socketGet(socket);
const restarter = new Restarter({ file: "/state/restarts.json", allowed: projectList.flatMap((p) => p.containers), get, post: socketPost(socket) });

const nasUrl = process.env.UNSCRYPTED_NAS_URL || "";
const nas = nasUrl ? nasCall({ url: nasUrl, fingerprint: process.env.UNSCRYPTED_NAS_FINGERPRINT || "",
  key: () => need(process.env.UNSCRYPTED_NAS_KEY_FILE || "/run/secrets/nas_key", "the NAS key") }) : null;

const projects = new Reading(() => readProjects(projectList, get), 10_000);
const disks = new Reading(() => readDisks(diskList), 30 * 60_000);
const machine = nas && new Reading(() => readMachine(nas, process.env.UNSCRYPTED_NAS_IFACE || null), 10_000);
const storage = nas && new Reading(() => readStorage(nas), 5 * 60_000);
const notices = nas && new Reading(() => readNotices(nas), 5 * 60_000);

const settingsFile = process.env.UNSCRYPTED_SPEED_SETTINGS || "/dash/settings.json";
function everyMinutes(): number {
  try {
    const v = JSON.parse(fs.readFileSync(settingsFile, "utf8")).speed?.everyMinutes;
    return (INTERVALS as readonly number[]).includes(v) ? v : DEFAULT_EVERY;
  } catch { return DEFAULT_EVERY; }   // no settings saved yet; the settings page reports a bad file itself
}
const reach = (host: string) => new Promise<boolean>((resolve) => {
  const s = net.connect({ host, port: 443, timeout: 4000 });
  const end = (ok: boolean) => { s.destroy(); resolve(ok); };
  s.on("connect", () => end(true)).on("timeout", () => end(false)).on("error", () => end(false));
});
const probe = async () => (await Promise.all(["1.1.1.1", "8.8.8.8"].map(reach))).includes(true);
const keeper = new SpeedKeeper({ file: "/state/speed.json", everyMinutes, probe, run: () => runTest(process.env.UNSCRYPTED_SPEED_SERVER || "") });
const tick = () => void keeper.tick().catch((e: Error) => console.warn(`speed: ${e.message}`)).finally(() => setTimeout(tick, 15_000));
tick();

async function read(): Promise<Overview> {
  const [p, d, m, s, n] = await Promise.all([projects.get(), disks.get(), machine?.get() ?? null, storage?.get() ?? null, notices?.get() ?? null]);
  const o = { projects: p, disks: d, machine: m, storage: s, notices: n,
    speed: { value: keeper.state(), at: Date.now(), error: null } };
  return { ...o, problems: findProblems(o), restarts: restarter.list() };
}

// Always 8195 inside the container; compose chooses the host port.
createServer(token, read, () => keeper.state(), () => keeper.request(),
  (container, by) => restarter.request(container, by)).listen(8195, "0.0.0.0", () => console.log(`collector listening (${projectList.length} projects, ${diskList.length} disks, NAS ${nas ? "set up" : "not set up"})`));
