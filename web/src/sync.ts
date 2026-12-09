import type { WsServerMessage } from '../../shared/types';

export type SyncMode = 'connecting' | 'live' | 'polling' | 'offline';

export interface SyncController {
  stop: () => void;
}

export function startRoomSync(params: {
  room: string;
  getRevision: () => number;
  onSyncNeeded: () => void;
  onModeChange: (mode: SyncMode) => void;
}): SyncController {
  let stopped = false;
  let ws: WebSocket | null = null;
  let retryDelay = 2000;
  let reconnectTimer: number | undefined;
  let pingTimer: number | undefined;
  let pollTimer: number | undefined;

  const clearTimers = () => {
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    if (pingTimer !== undefined) clearInterval(pingTimer);
    if (pollTimer !== undefined) clearInterval(pollTimer);
    reconnectTimer = undefined;
    pingTimer = undefined;
    pollTimer = undefined;
  };

  const stopPolling = () => {
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  };

  const startPolling = () => {
    if (stopped || pollTimer !== undefined) return;
    params.onModeChange(navigator.onLine ? 'polling' : 'offline');
    pollTimer = window.setInterval(() => {
      if (!document.hidden && navigator.onLine) {
        params.onSyncNeeded();
      }
    }, 5000);
  };

  const scheduleReconnect = () => {
    if (stopped) return;
    startPolling();
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    reconnectTimer = window.setTimeout(() => {
      if (!stopped && navigator.onLine) connectWs();
    }, retryDelay);
    retryDelay = Math.min(30000, retryDelay * 2);
  };

  const connectWs = () => {
    if (stopped) return;
    if (!navigator.onLine) {
      params.onModeChange('offline');
      return;
    }

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/api/ws?room=${encodeURIComponent(params.room)}`;

    try {
      ws = new WebSocket(url);
    } catch {
      scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      if (stopped) {
        ws?.close();
        return;
      }
      retryDelay = 2000;
      stopPolling();
      params.onModeChange('live');

      // Lightweight text 'ping' answered automatically by DO without waking from hibernation
      pingTimer = window.setInterval(() => {
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send('ping');
        }
      }, 30000);
    };

    ws.onmessage = (evt) => {
      if (typeof evt.data !== 'string' || evt.data === 'pong') return;
      try {
        const msg = JSON.parse(evt.data) as WsServerMessage;
        if (
          (msg.type === 'changed' || msg.type === 'connected') &&
          typeof msg.revision === 'number' &&
          msg.revision > params.getRevision()
        ) {
          params.onSyncNeeded();
        }
      } catch {
        // ignore malformed frames
      }
    };

    ws.onclose = () => {
      if (pingTimer !== undefined) {
        clearInterval(pingTimer);
        pingTimer = undefined;
      }
      ws = null;
      if (!stopped) scheduleReconnect();
    };

    ws.onerror = () => {
      ws?.close();
    };
  };

  const onVisibility = () => {
    if (!document.hidden && !stopped) {
      params.onSyncNeeded();
      if (!ws && navigator.onLine) connectWs();
    }
  };

  const onOnline = () => {
    if (stopped) return;
    retryDelay = 2000;
    params.onSyncNeeded();
    if (!ws) connectWs();
  };

  const onOffline = () => {
    params.onModeChange('offline');
  };

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);

  params.onModeChange('connecting');
  connectWs();

  return {
    stop() {
      stopped = true;
      clearTimers();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      if (ws) {
        ws.onclose = null;
        ws.onerror = null;
        ws.close();
        ws = null;
      }
    },
  };
}
