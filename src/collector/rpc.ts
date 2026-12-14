/** JSON-RPC 2.0 bookkeeping for the NAS websocket: which reply belongs to which call. */
export type NasCall = (method: string, params?: unknown[]) => Promise<any>;

interface Waiting { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

export function createRpc(send: (text: string) => void, timeoutMs = 20_000) {
  let next = 1;
  const waiting = new Map<number, Waiting>();
  const take = (id: number) => {
    const w = waiting.get(id);
    if (w) { waiting.delete(id); clearTimeout(w.timer); }
    return w;
  };
  const call: NasCall = (method, params = []) => new Promise((resolve, reject) => {
    const id = next++;
    const timer = setTimeout(() => take(id)?.reject(new Error(`${method}: no answer from the NAS`)), timeoutMs);
    waiting.set(id, { method, resolve, reject, timer });
    send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
  return {
    call,
    receive(text: string): void {
      const m = JSON.parse(text);
      const w = take(m.id);
      if (!w) return;
      if (m.error) w.reject(new Error(`${w.method}: ${m.error.data?.reason ?? m.error.message}`));
      else w.resolve(m.result);
    },
    fail(reason: string): void {
      for (const id of [...waiting.keys()]) { const w = take(id)!; w.reject(new Error(`${w.method}: ${reason}`)); }
    },
  };
}
