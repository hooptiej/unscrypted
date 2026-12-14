import WebSocket from "ws";
import { TLSSocket } from "tls";
import { createRpc, NasCall } from "./rpc";

export interface NasOptions { url: string; key: () => string; fingerprint: string }

/**
 * Connects on first use and again after a drop. The certificate is checked by fingerprint (a home
 * NAS has a self-signed one), and the key is only sent once it has matched.
 */
export function nasCall(o: NasOptions): NasCall {
  let live: Promise<NasCall> | null = null;
  const open = () => new Promise<NasCall>((resolve, reject) => {
    const ws = new WebSocket(o.url, { rejectUnauthorized: false, handshakeTimeout: 10_000 });
    const rpc = createRpc((t) => ws.send(t));
    let dead = false;
    const drop = (reason: string) => {
      if (dead) return;
      dead = true;
      live = null;
      rpc.fail(reason);
      reject(new Error(reason));
      ws.terminate();
    };
    let pinned = false;
    ws.on("upgrade", (res) => { pinned = (res.socket as TLSSocket).getPeerCertificate?.().fingerprint256 === o.fingerprint; });
    ws.on("open", () => {
      if (!pinned) return drop("The NAS certificate doesn't match UNSCRYPTED_NAS_FINGERPRINT, so the key was not sent.");
      let key: string;
      try { key = o.key(); } catch (e) { return drop((e as Error).message); }
      rpc.call("auth.login_with_api_key", [key])
        .then((ok) => (ok === true ? resolve(rpc.call) : drop("The NAS refused the API key.")))
        .catch((e: Error) => drop(e.message));
    });
    ws.on("message", (d) => rpc.receive(String(d)));
    ws.on("error", (e) => drop(`Couldn't reach the NAS (${e.message})`));
    ws.on("close", () => drop("The NAS closed the connection."));
  });
  return async (method, params) => (await (live ??= open()))(method, params);
}
