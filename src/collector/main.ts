import * as fs from "fs";
import { parseConfig } from "./config";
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
const projects = parseConfig(need(process.env.UNSCRYPTED_COLLECTOR_CONFIG || "/config/collector.json", "the project list"));
const get = socketGet(process.env.UNSCRYPTED_DOCKER_SOCKET || "/var/run/docker.sock");

// Always 8195 inside the container; compose chooses the host port.
createServer(token, new Reading(() => readProjects(projects, get), 10_000))
  .listen(8195, "0.0.0.0", () => console.log(`collector listening (${projects.length} projects)`));
