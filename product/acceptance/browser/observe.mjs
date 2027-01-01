import { check } from "./private.mjs";

// Keep only correlations on an open stock socket, never payloads.
export function observe({ origin, title }) {
  const sockets = new Map();
  const state = {
    documents: 0,
    live: () => [...sockets.values()].find(socket => socket.rpc && socket.thread),
    event(method, { requestId, url, type, response }) {
      if (method === "Network.responseReceived") {
        if (type === "Document") {
          state.documents++;
          state.document = response.status;
          check(new URL(response.url).origin === origin);
        }
        if (response.url === origin + "/api/auth/browser-session") state.pair = response.status;
      }
      if (method === "Network.webSocketCreated") {
        const ws = new URL(url);
        check(ws.protocol === "wss:" && ws.host === new URL(origin).host && !ws.username && !ws.password);
        if (ws.pathname === "/ws" && ws.searchParams.get("orchestrationProtocol") === "2") {
          sockets.set(requestId, { requests: new Map() });
        }
      }
      const socket = sockets.get(requestId);
      if (!socket) return;
      if (method === "Network.webSocketClosed") {
        socket.closed = true;
        sockets.delete(requestId);
      }
      if (method === "Network.webSocketHandshakeResponseReceived") socket.open = response.status === 101;
      if (!socket.open || response?.opcode !== 1) return;
      for (const msg of [JSON.parse(response.payloadData)].flat()) {
        if (method === "Network.webSocketFrameSent" && msg._tag === "Request" &&
            Number.isSafeInteger(msg.id) && typeof msg.tag === "string") {
          socket.requests.set(msg.id, msg.tag);
        }
        if (method !== "Network.webSocketFrameReceived" || !socket.requests.has(msg.requestId)) continue;
        if (msg._tag === "Exit") {
          if (msg.exit?._tag === "Success") socket.rpc = true;
          socket.requests.delete(msg.requestId);
        }
        if (msg._tag !== "Chunk" || !msg.values?.length) continue;
        socket.rpc = true;
        if (socket.requests.get(msg.requestId) !== "orchestration.subscribeShell") continue;
        for (const { snapshot, ids } of msg.values) {
          if (!snapshot?.threads) continue;
          const rows = snapshot.threads.filter(t => t.title === title);
          check(rows.length <= 1);
          const id = rows[0]?.id;
          socket.thread = Number.isInteger(id) ? ids[id] : id;
          check(!socket.thread || typeof socket.thread === "string");
        }
      }
    },
    cut() {
      const current = state.live();
      check(current);
      const old = new Set(sockets.values());
      const documents = state.documents;
      return () => {
        check(state.documents === documents);
        return current.closed && [...sockets.values()].some(s => !old.has(s) && s.rpc);
      };
    },
  };
  return state;
}
