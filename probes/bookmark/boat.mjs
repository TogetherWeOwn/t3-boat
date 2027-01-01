export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.origin === "https://boat.dev") return env.CONTROL.fetch(request);
    if (url.origin !== env.BOAT_ORIGIN) return new Response(null, { status: 502 });
    const headers = request.headers;
    const cookies = (headers.get("cookie") ?? "").split(/;\s*/);
    if (cookies.filter(part => part.startsWith("_port_auth=")).join() !== `_port_auth=${env.BOAT_PORT_AUTH}` ||
        cookies.some(part => part.startsWith("__Host-t3-boat=")) ||
        headers.get("x-t3-boat-runtime") !== env.RUNTIME_TOKEN ||
        (headers.has("origin") && headers.get("origin") !== env.BOAT_ORIGIN)) {
      return new Response(null, { status: 403 });
    }
    const port = await env.CONTROL.fetch("http://fixture.invalid" + url.pathname, { method: request.method });
    if (!port.ok) return port;
    // The external service is pinned to the loopback Rust listener. Leave
    // the private Host, headers, body and WebSocket upgrade intact.
    return env.RUNTIME.fetch(request);
  },
};
