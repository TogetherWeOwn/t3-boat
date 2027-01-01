// One unary Effect RPC on the pinned stock server. All input and output are
// private pipes to the probe, including the disposable local bearer session.
import { readFileSync } from "node:fs";

try {
  const { port, token, tag, payload } = JSON.parse(readFileSync(0, "utf8"));
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?orchestrationProtocol=2`, {
    headers: { authorization: `Bearer ${token}` },
  });
  try {
    const value = await new Promise((resolve, reject) => {
      socket.addEventListener("error", reject);
      socket.addEventListener("close", reject);
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] }));
      });
      socket.addEventListener("message", (event) => {
        try {
          const reply = JSON.parse(event.data);
          if (reply._tag === "Exit" && reply.requestId === "1" && reply.exit._tag === "Success") {
            resolve(reply.exit.value);
          } else {
            reject();
          }
        } catch (error) {
          reject(error);
        }
      });
    });
    process.stdout.write(JSON.stringify(value));
  } finally {
    socket.close();
  }
} catch {
  process.exitCode = 1;
}
