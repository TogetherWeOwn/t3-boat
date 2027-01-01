// Take only the first list from the stock streaming RPC. The session stays in pipes.
import { readFileSync } from "node:fs";

const { port, token } = JSON.parse(readFileSync(0, "utf8"));
const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?orchestrationProtocol=2`, {
  headers: { authorization: `Bearer ${token}` },
});
try {
  const snapshot = await new Promise((resolve, reject) => {
    socket.addEventListener("error", reject);
    socket.addEventListener("close", reject);
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({
        _tag: "Request", id: "1", tag: "scheduledTasks.subscribe", payload: {}, headers: [],
      }));
    });
    socket.addEventListener("message", ({ data }) => {
      const reply = JSON.parse(data);
      if (reply._tag === "Chunk" && reply.requestId === "1") resolve(reply.values[0].tasks);
      else reject();
    });
  });
  process.stdout.write(JSON.stringify(snapshot));
} finally {
  socket.close();
}
