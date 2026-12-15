import * as http from "http";
import * as crypto from "crypto";
import { Overview } from "./overview";
import { SpeedState, summary } from "./speed";

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

const fail = (attempted: string, happened: string, next: string) =>
  ({ error: { attempted, happened, changed: "Nothing.", next } });

async function takeRestart(req: http.IncomingMessage, res: http.ServerResponse, restart: (container: string, by: string) => string | null): Promise<void> {
  const attempted = "Restart a container";
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1000) return send(res, 413, fail(attempted, "The request is too long.", "Reload the page and try again."));
  }
  let asked: { container?: unknown; by?: unknown };
  try { asked = JSON.parse(body) ?? {}; } catch { asked = {}; }
  if (typeof asked.container !== "string" || !asked.container) return send(res, 400, fail(attempted, "No container was named.", "Reload the page and try again."));
  const why = restart(asked.container, typeof asked.by === "string" ? asked.by : "unknown");
  return why ? send(res, 409, fail(attempted, why, "Look at the Projects panel.")) : send(res, 202, { started: asked.container });
}

export function createServer(token: string, read: () => Promise<Overview>, speed: () => SpeedState, check: () => string | null,
  restart: (container: string, by: string) => string | null): http.Server {
  const hash = (s: string) => crypto.createHash("sha256").update(s).digest();
  const want = hash(`Bearer ${token}`);
  return http.createServer((req, res) => {
    // No token: the open dashboard must hold none, and these figures are on the wall anyway.
    if (req.method === "GET" && req.url === "/v1/speed") return send(res, 200, summary(speed()));
    if (req.method === "POST" && req.url === "/v1/speed/test") {
      const why = check();
      return why ? send(res, 409, fail("Run a speed test", why, "Wait a moment and press it again.")) : send(res, 202, summary(speed()));
    }
    if (!crypto.timingSafeEqual(hash(req.headers.authorization ?? ""), want))
      return send(res, 401, fail("Ask the collector", "The token is missing or wrong.", "Check secrets/collector_token on both services."));
    if (req.method === "POST" && req.url === "/v1/restart") return void takeRestart(req, res, restart);
    if (req.method !== "GET" || req.url !== "/v1/overview")
      return send(res, 404, fail("Ask the collector", "It has no such page.", "Use GET /v1/overview."));
    read().then((s) => send(res, 200, s))
      .catch((e: Error) => send(res, 500, fail("Read the overview", e.message, "Look at the collector's log.")));
  });
}
