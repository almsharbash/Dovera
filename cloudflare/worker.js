const MAX_TEST_MESSAGE_BYTES = 16 * 1024;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health" && request.method === "GET") {
      return Response.json({
        ok: true,
        service: "dovera-cloudflare-test",
        mode: "ephemeral-websocket-test",
        storesChatHistory: false
      }, {
        headers: { "Cache-Control": "no-store" }
      });
    }

    if (url.pathname.startsWith("/ws/")) {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("WebSocket upgrade required", { status: 426 });
      }

      const origin = request.headers.get("Origin");
      if (!origin || origin !== url.origin) {
        return new Response("Cross-origin WebSocket requests are not allowed", { status: 403 });
      }

      const roomId = url.pathname.slice("/ws/".length);
      if (!/^[A-Za-z0-9_-]{32,64}$/.test(roomId)) {
        return new Response("Invalid temporary test room", { status: 400 });
      }

      const room = env.CHAT_ROOMS.get(env.CHAT_ROOMS.idFromName(roomId));
      return room.fetch(request);
    }

    return env.ASSETS.fetch(request);
  }
};

export class ChatRoom {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({
      type: "test-ready",
      note: "Temporary relay only. Do not send private messages."
    }));

    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(sender, message) {
    if (typeof message !== "string") {
      sender.close(1003, "Text messages only");
      return;
    }

    if (new TextEncoder().encode(message).byteLength > MAX_TEST_MESSAGE_BYTES) {
      sender.close(1009, "Test message too large");
      return;
    }

    let payload;
    try {
      payload = JSON.parse(message);
    } catch {
      sender.close(1007, "Invalid JSON");
      return;
    }

    if (!payload || payload.type !== "test" ||
        typeof payload.text !== "string" ||
        payload.text.length > 1000) {
      sender.close(1008, "Only short test messages are accepted");
      return;
    }

    const relay = JSON.stringify({
      type: "test",
      text: payload.text,
      sentAt: Date.now()
    });

    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState === WebSocket.OPEN) {
        try {
          socket.send(relay);
        } catch {
          // A disconnected test socket is ignored.
        }
      }
    }
  }

  webSocketClose(socket, code, reason) {
    try {
      socket.close(code, reason);
    } catch {
      // The connection may already be closed.
    }
  }

  webSocketError(socket) {
    try {
      socket.close(1011, "Temporary relay error");
    } catch {
      // The connection may already be closed.
    }
  }
}
