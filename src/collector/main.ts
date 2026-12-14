import * as fs from "fs";
import { parseConfig, parseDisks } from "./config";
import { readDisks } from "./disks";
import { nasCall } from "./nas";
import { readMachine, readNotices, readStorage } from "./nasRead";
import { findProblems, Overview } from "./overview";
import { Reading } from "./reading";
import { readProjects, socketGet } from "./docker";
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
const get = socketGet(process.env.UNSCRYPTED_DOCKER_SOCKET || "/var/run/docker.sock");

const nasUrl = process.env.UNSCRYPTED_NAS_URL || "";
const nas = nasUrl ? nasCall({ url: nasUrl, fingerprint: process.env.UNSCRYPTED_NAS_FINGERPRINT || "",
  key: () => need(process.env.UNSCRYPTED_NAS_KEY_FILE || "/run/secrets/nas_key", "the NAS key") }) : null;

const projects = new Reading(() => readProjects(projectList, get), 10_000);
const disks = new Reading(() => readDisks(diskList), 30 * 60_000);
const machine = nas && new Reading(() => readMachine(nas, process.env.UNSCRYPTED_NAS_IFACE || null), 10_000);
const storage = nas && new Reading(() => readStorage(nas), 5 * 60_000);
const notices = nas && new Reading(() => readNotices(nas), 5 * 60_000);

async function read(): Promise<Overview> {
  const [p, d, m, s, n] = await Promise.all([projects.get(), disks.get(), machine?.get() ?? null, storage?.get() ?? null, notices?.get() ?? null]);
  const o = { projects: p, disks: d, machine: m, storage: s, notices: n };
  return { ...o, problems: findProblems(o) };
}

// Always 8195 inside the container; compose chooses the host port.
createServer(token, read).listen(8195, "0.0.0.0", () => console.log(`collector listening (${projectList.length} projects, ${diskList.length} disks, NAS ${nas ? "set up" : "not set up"})`));
