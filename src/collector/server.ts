import * as http from "http";
import * as crypto from "crypto";
import { Reading } from "./reading";
import { ProjectState } from "./docker";

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

const fail = (attempted: string, happened: string, next: string) =>
  ({ error: { attempted, happened, changed: "Nothing.", next } });

export function createServer(token: string, projects: Reading<ProjectState[]>): http.Server {
  const hash = (s: string) => crypto.createHash("sha256").update(s).digest();
  const want = hash(`Bearer ${token}`);
  return http.createServer((req, res) => {
    if (!crypto.timingSafeEqual(hash(req.headers.authorization ?? ""), want))
      return send(res, 401, fail("Ask the collector", "The token is missing or wrong.", "Check secrets/collector_token on both services."));
    if (req.method !== "GET" || req.url !== "/v1/projects")
      return send(res, 404, fail("Ask the collector", "It has no such page.", "Use GET /v1/projects."));
    projects.get().then((s) => send(res, 200, s))
      .catch((e: Error) => send(res, 500, fail("Read the projects", e.message, "Look at the collector's log.")));
  });
}
