import type { Env } from './env';

/**
 * Minimal SQLite-backed Durable Object using the WebSocket Hibernation API.
 *
 * Responsibilities:
 * - Accept WebSocket connections per room and let them hibernate with ~0 idle duration.
 * - Auto-respond to 'ping' with 'pong' without waking the DO.
 * - Broadcast tiny `{ type: "changed", revision }` notifications when D1 mutates.
 *
 * Intentionally does NOT store clipboard data, track online presence, or run alarms.
 */
export class RoomHub {
  private readonly state: DurableObjectState;

  constructor(state: DurableObjectState, _env: Env) {
    this.state = state;
    if (
      typeof WebSocketRequestResponsePair !== 'undefined' &&
      typeof this.state.setWebSocketAutoResponse === 'function'
    ) {
      this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === '/notify') {
      const body = (await request.json().catch(() => ({}))) as { revision?: number };
      const payload = JSON.stringify({
        type: 'changed',
        revision: Number(body.revision ?? 0),
      });

      for (const ws of this.state.getWebSockets()) {
        try {
          ws.send(payload);
        } catch {
          try {
            ws.close(1011, 'Send failed');
          } catch {
            // ignore already closed socket
          }
        }
      }

      return new Response('OK');
    }

    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      this.state.acceptWebSocket(server);

      const revisionParam = url.searchParams.get('revision');
      const revision = revisionParam ? Number(revisionParam) : undefined;
      try {
        server.send(
          JSON.stringify(
            Number.isFinite(revision) ? { type: 'connected', revision } : { type: 'connected' },
          ),
        );
      } catch {
        // ignore
      }

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response('Not Found', { status: 404 });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    // Non-'ping' messages are ignored; auto-response handles 'ping' -> 'pong' while hibernated.
    if (typeof message === 'string' && message === 'ping') {
      try {
        ws.send('pong');
      } catch {
        // ignore
      }
    }
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // ignore
    }
  }

  webSocketError(ws: WebSocket): void {
    try {
      ws.close(1011, 'WebSocket error');
    } catch {
      // ignore
    }
  }
}

export async function notifyRoomChanged(env: Env, room: string, revision: number): Promise<void> {
  if (!env.ROOM_HUB) return;
  try {
    const id = env.ROOM_HUB.idFromName(room);
    const stub = env.ROOM_HUB.get(id);
    await stub.fetch('https://room-hub/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision }),
    });
  } catch {
    // Notification is best-effort; clients reconcile via /api/changes revision.
  }
}
