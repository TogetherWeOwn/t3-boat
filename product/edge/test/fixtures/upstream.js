export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const record = {
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers),
      body: request.body && url.pathname !== "/upload" ? await request.text() : null,
    };
    const control = await env.SIMULATOR.fetch("https://simulator.invalid/record", {
      method: "POST",
      body: JSON.stringify(record),
    });
    const reply = await control.json();
    if (reply.disconnect) throw new Error("Synthetic lost reply");
    if (url.pathname === "/ws") {
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      server.addEventListener("message", event => server.send(event.data));
      server.addEventListener("close", event => server.close(event.code, event.reason));
      return new Response(null, {
        status: 101, webSocket: client, headers: { "sec-websocket-protocol": "t3-fixture" },
      });
    }
    if (url.pathname === "/upload") return new Response(request.body);
    if (url.pathname === "/stream") {
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode("first\n"));
          await env.SIMULATOR.fetch("https://simulator.invalid/finish-stream");
          controller.enqueue(new TextEncoder().encode("last\n"));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    const headers = new Headers(reply.headers);
    for (const cookie of reply.cookies ?? []) headers.append("set-cookie", cookie);
    if (reply.json !== undefined) return Response.json(reply.json, { status: reply.status, headers });
    return new Response(reply.body, { status: reply.status, headers });
  },
};
