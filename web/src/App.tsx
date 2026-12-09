import { For, Show, createEffect, createSignal, onCleanup, onMount } from 'solid-js';
import type { AppConfig, ClipItem } from '../../shared/types';
import {
  ApiError,
  apiClearRoom,
  apiCreateText,
  apiDeleteItem,
  apiLogin,
  apiLogout,
  apiUpdateText,
  fetchBootstrap,
  fetchChanges,
  fetchItemsPage,
  fileUrl,
  thumbUrl,
  uploadFileSmart,
} from './api';
import { startRoomSync, type SyncController, type SyncMode } from './sync';
import {
  copyText,
  formatBytes,
  formatExpiry,
  formatRelativeTime,
  loadDeviceName,
  parseRoomFromPath,
  roomToPath,
  saveDeviceName,
} from './utils';

interface UploadTask {
  id: number;
  file: File;
  progress: number;
  error?: string;
  controller: AbortController;
}

const DEFAULT_CONFIG: AppConfig = {
  maxTextLength: 100_000,
  maxFileSize: 100 * 1024 * 1024,
  fileExpireSeconds: 7 * 24 * 60 * 60,
  chunkSize: 5 * 1024 * 1024,
};

const APPLE_SHORTCUTS = [
  { file: 'Clip-Send-Text.shortcut', title: 'Send Text', desc: 'Send clipboard or selected text' },
  { file: 'Clip-Send-File.shortcut', title: 'Send Image / File', desc: 'Send screenshot, photo or file' },
  { file: 'Clip-Receive.shortcut', title: 'Receive Latest', desc: 'Copy latest text/image or save file' },
] as const;

export function App() {
  const [room, setRoom] = createSignal(parseRoomFromPath(location.pathname));
  const [authRequired, setAuthRequired] = createSignal(false);
  const [authenticated, setAuthenticated] = createSignal(true);
  const [loading, setLoading] = createSignal(true);
  const [password, setPassword] = createSignal('');
  const [authErr, setAuthErr] = createSignal('');
  const [loggingIn, setLoggingIn] = createSignal(false);

  const [items, setItems] = createSignal<ClipItem[]>([]);
  const [revision, setRevision] = createSignal(0);
  const [hasMore, setHasMore] = createSignal(false);
  const [nextBeforeId, setNextBeforeId] = createSignal<number | null>(null);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [config, setConfig] = createSignal<AppConfig>(DEFAULT_CONFIG);

  const [draft, setDraft] = createSignal('');
  const [sending, setSending] = createSignal(false);
  const [error, setError] = createSignal('');
  const [syncMode, setSyncMode] = createSignal<SyncMode>('connecting');

  const [deviceName, setDeviceName] = createSignal(loadDeviceName());
  const [editingRoom, setEditingRoom] = createSignal(false);
  const [roomInput, setRoomInput] = createSignal('');
  const [editingDevice, setEditingDevice] = createSignal(false);
  const [deviceInput, setDeviceInput] = createSignal('');

  const [copiedId, setCopiedId] = createSignal<number | null>(null);
  const [editingId, setEditingId] = createSignal<number | null>(null);
  const [editDraft, setEditDraft] = createSignal('');
  const [expandedIds, setExpandedIds] = createSignal<Set<number>>(new Set());
  const [confirmClear, setConfirmClear] = createSignal(false);
  const [lightboxItem, setLightboxItem] = createSignal<ClipItem | null>(null);
  const [showShortcuts, setShowShortcuts] = createSignal(false);
  const [readyShortcuts, setReadyShortcuts] = createSignal<Set<string>>(new Set());
  const [copiedShortcut, setCopiedShortcut] = createSignal('');
  const [zoomQrFile, setZoomQrFile] = createSignal('');

  const [uploads, setUploads] = createSignal<UploadTask[]>([]);
  const [dragging, setDragging] = createSignal(false);
  const [now, setNow] = createSignal(Date.now());

  let fileInputRef: HTMLInputElement | undefined;
  let syncCtrl: SyncController | undefined;
  let syncing = false;
  let nextUploadId = 1;
  let dragDepth = 0;

  const mergeUpserted = (incoming: ClipItem[], deletedIds: number[]) => {
    const delSet = new Set(deletedIds);
    setItems((prev) => {
      const map = new Map<number, ClipItem>();
      for (const it of prev) {
        if (!delSet.has(it.id)) map.set(it.id, it);
      }
      for (const it of incoming) {
        if (!delSet.has(it.id)) map.set(it.id, it);
      }
      return [...map.values()].sort((a, b) => b.id - a.id);
    });
  };

  const syncChanges = async () => {
    if (syncing || !authenticated()) return;
    syncing = true;
    const activeRoom = room();
    try {
      const res = await fetchChanges(activeRoom, revision());
      if (activeRoom !== room()) return;
      if (res.reset) {
        setItems(res.items);
        setHasMore(res.items.length >= 10);
        setNextBeforeId(res.items.length ? res.items[res.items.length - 1].id : null);
      } else if (res.items.length || res.deletedIds.length) {
        mergeUpserted(res.items, res.deletedIds);
      }
      if (res.revision > revision()) {
        setRevision(res.revision);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuthenticated(false);
        syncCtrl?.stop();
      }
    } finally {
      syncing = false;
    }
  };

  const loadRoom = async (targetRoom: string) => {
    syncCtrl?.stop();
    syncCtrl = undefined;
    setLoading(true);
    setError('');
    setConfirmClear(false);
    setEditingId(null);

    try {
      const data = await fetchBootstrap(targetRoom);
      if (targetRoom !== room()) return;
      setAuthRequired(data.authRequired);
      setAuthenticated(data.authenticated);
      setConfig(data.config);

      if (!data.authenticated) {
        setItems([]);
        setRevision(0);
        setLoading(false);
        return;
      }

      setItems(data.items);
      setRevision(data.revision);
      setHasMore(data.hasMore);
      setNextBeforeId(data.nextBeforeId);
      setLoading(false);

      // Start background WebSocket sync without blocking initial UI render
      syncCtrl = startRoomSync({
        room: targetRoom,
        getRevision: () => revision(),
        onSyncNeeded: () => {
          void syncChanges();
        },
        onModeChange: (m) => setSyncMode(m),
      });
    } catch (err) {
      setLoading(false);
      setError(err instanceof Error ? err.message : 'Failed to load room');
    }
  };

  createEffect(() => {
    const r = room();
    document.title = r === 'default' ? 'Clip' : `Clip · ${r}`;
    void loadRoom(r);
  });

  onMount(() => {
    const onPopState = () => setRoom(parseRoomFromPath(location.pathname));
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (zoomQrFile()) setZoomQrFile('');
        else if (showShortcuts()) setShowShortcuts(false);
        else setLightboxItem(null);
      }
    };
    const onPaste = (e: ClipboardEvent) => {
      if (!authenticated()) return;
      const files: File[] = [];
      const clipItems = e.clipboardData?.items;
      if (clipItems) {
        for (const item of clipItems) {
          if (item.kind === 'file') {
            const f = item.getAsFile();
            if (f) files.push(f);
          }
        }
      }
      if (files.length > 0) {
        e.preventDefault();
        enqueueUploads(files);
      }
    };
    const onDragEnter = (e: DragEvent) => {
      if (!authenticated() || !e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
      dragDepth++;
      setDragging(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!authenticated() || !e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
    };
    const onDragLeave = () => {
      if (dragDepth > 0) dragDepth--;
      if (dragDepth === 0) setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      dragDepth = 0;
      setDragging(false);
      if (!authenticated()) return;
      const files = Array.from(e.dataTransfer?.files || []);
      if (files.length > 0) {
        e.preventDefault();
        enqueueUploads(files);
      }
    };

    const tick = window.setInterval(() => setNow(Date.now()), 30000);

    window.addEventListener('popstate', onPopState);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('paste', onPaste);
    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);

    onCleanup(() => {
      syncCtrl?.stop();
      clearInterval(tick);
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('paste', onPaste);
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    });
  });

  const switchRoom = (raw: string) => {
    const cleaned = raw.trim().replace(/^\/+|\/+$/g, '').replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 64) || 'default';
    setEditingRoom(false);
    if (cleaned !== room()) {
      history.pushState(null, '', roomToPath(cleaned));
      setRoom(cleaned);
    }
  };

  const handleLogin = async (e: Event) => {
    e.preventDefault();
    setAuthErr('');
    setLoggingIn(true);
    try {
      await apiLogin(password());
      setPassword('');
      await loadRoom(room());
    } catch (err) {
      setAuthErr(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setLoggingIn(false);
    }
  };

  const handleLogout = async () => {
    syncCtrl?.stop();
    await apiLogout().catch(() => {});
    setAuthenticated(false);
    setItems([]);
  };

  const handleSendText = async () => {
    const text = draft();
    if (!text.trim() || sending()) return;
    setSending(true);
    setError('');
    try {
      const { item } = await apiCreateText(room(), text, deviceName());
      setDraft('');
      mergeUpserted([item], []);
      if (item.revision > revision()) setRevision(item.revision);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Send failed');
    } finally {
      setSending(false);
    }
  };

  const runUpload = async (task: UploadTask) => {
    const activeRoom = room();
    try {
      const item = await uploadFileSmart({
        room: activeRoom,
        file: task.file,
        deviceName: deviceName(),
        chunkSize: config().chunkSize,
        signal: task.controller.signal,
        onProgress: (pct) => {
          setUploads((prev) => prev.map((u) => (u.id === task.id ? { ...u, progress: pct } : u)));
        },
      });
      setUploads((prev) => prev.filter((u) => u.id !== task.id));
      if (activeRoom === room()) {
        mergeUpserted([item], []);
        if (item.revision > revision()) setRevision(item.revision);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Upload failed';
      if (msg === 'Upload cancelled') {
        setUploads((prev) => prev.filter((u) => u.id !== task.id));
        return;
      }
      setUploads((prev) => prev.map((u) => (u.id === task.id ? { ...u, error: msg } : u)));
    }
  };

  const enqueueUploads = (files: File[]) => {
    setError('');
    for (const file of files) {
      if (file.size > config().maxFileSize) {
        setError(`${file.name} exceeds ${formatBytes(config().maxFileSize)} limit`);
        continue;
      }
      const task: UploadTask = {
        id: nextUploadId++,
        file,
        progress: 0,
        controller: new AbortController(),
      };
      setUploads((prev) => [task, ...prev]);
      void runUpload(task);
    }
  };

  const retryUpload = (id: number) => {
    const existing = uploads().find((u) => u.id === id);
    if (!existing) return;
    const fresh: UploadTask = {
      id: existing.id,
      file: existing.file,
      progress: 0,
      controller: new AbortController(),
    };
    setUploads((prev) => prev.map((u) => (u.id === id ? fresh : u)));
    void runUpload(fresh);
  };

  const cancelUpload = (id: number) => {
    const existing = uploads().find((u) => u.id === id);
    existing?.controller.abort();
    setUploads((prev) => prev.filter((u) => u.id !== id));
  };

  const handleCopy = async (item: ClipItem) => {
    if (!item.content) return;
    if (await copyText(item.content)) {
      setCopiedId(item.id);
      setTimeout(() => {
        if (copiedId() === item.id) setCopiedId(null);
      }, 1500);
    }
  };

  const handleSaveEdit = async (id: number) => {
    const text = editDraft();
    if (!text.trim()) return;
    try {
      const { item } = await apiUpdateText(room(), id, text);
      mergeUpserted([item], []);
      if (item.revision > revision()) setRevision(item.revision);
      setEditingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed');
    }
  };

  const handleDelete = async (id: number) => {
    try {
      const res = await apiDeleteItem(room(), id);
      mergeUpserted([], [id]);
      if (res.revision > revision()) setRevision(res.revision);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed');
    }
  };

  const handleClearAll = async () => {
    if (!confirmClear()) {
      setConfirmClear(true);
      setTimeout(() => setConfirmClear(false), 4000);
      return;
    }
    setConfirmClear(false);
    try {
      const res = await apiClearRoom(room());
      setItems([]);
      setHasMore(false);
      setNextBeforeId(null);
      if (res.revision > revision()) setRevision(res.revision);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Clear failed');
    }
  };

  const handleLoadMore = async () => {
    const before = nextBeforeId();
    if (!before || loadingMore()) return;
    setLoadingMore(true);
    try {
      const page = await fetchItemsPage(room(), before, 20);
      mergeUpserted(page.items, []);
      setHasMore(page.hasMore);
      setNextBeforeId(page.nextBeforeId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load history');
    } finally {
      setLoadingMore(false);
    }
  };

  const toggleExpand = (id: number) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openShortcuts = async () => {
    setShowShortcuts(true);
    try {
      const resp = await fetch('/shortcuts/manifest.json', { cache: 'no-cache' });
      if (resp.ok) {
        const data = (await resp.json()) as { files?: string[] };
        setReadyShortcuts(new Set(data.files ?? []));
      }
    } catch {
      // ignore
    }
  };

  const copyShortcutUrl = async (file: string) => {
    const url = `${location.origin}/shortcuts/${file}`;
    if (await copyText(url)) {
      setCopiedShortcut(file);
      setTimeout(() => {
        if (copiedShortcut() === file) setCopiedShortcut('');
      }, 1500);
    }
  };

  const expireDays = () => Math.max(1, Math.round(config().fileExpireSeconds / 86400));

  const statusLabel = () => {
    const m = syncMode();
    if (m === 'live') return 'Connected';
    if (m === 'polling') return 'Polling';
    if (m === 'offline') return 'Offline';
    return 'Connecting...';
  };

  return (
    <div class="wrap">
      <Show
        when={authenticated()}
        fallback={
          <form class="auth-box" onSubmit={handleLogin}>
            <h1 class="brand">Clip</h1>
            <div class="file-meta">Enter password to access room "{room()}"</div>
            <input
              class="auth-input"
              type="password"
              placeholder="Password"
              autocomplete="current-password"
              value={password()}
              onInput={(e) => setPassword(e.currentTarget.value)}
              autofocus
            />
            <Show when={authErr()}>
              <div class="err-banner">{authErr()}</div>
            </Show>
            <button class="btn btn-primary" type="submit" disabled={loggingIn() || !password()}>
              {loggingIn() ? 'Unlocking...' : 'Unlock'}
            </button>
          </form>
        }
      >
        <header class="hdr">
          <div class="hdr-left">
            <h1 class="brand">Clip</h1>
            <Show
              when={!editingRoom()}
              fallback={
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    switchRoom(roomInput());
                  }}
                >
                  <input
                    class="pill-input"
                    value={roomInput()}
                    onInput={(e) => setRoomInput(e.currentTarget.value)}
                    onBlur={() => setEditingRoom(false)}
                    placeholder="room name"
                    autofocus
                  />
                </form>
              }
            >
              <button
                class="pill"
                type="button"
                title="Switch room"
                onClick={() => {
                  setRoomInput(room());
                  setEditingRoom(true);
                }}
              >
                /{room()}
              </button>
            </Show>
          </div>

          <div class="hdr-right">
            <Show
              when={!editingDevice()}
              fallback={
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    setDeviceName(saveDeviceName(deviceInput()));
                    setEditingDevice(false);
                  }}
                >
                  <input
                    class="pill-input"
                    value={deviceInput()}
                    onInput={(e) => setDeviceInput(e.currentTarget.value)}
                    onBlur={() => {
                      setDeviceName(saveDeviceName(deviceInput()));
                      setEditingDevice(false);
                    }}
                    placeholder="Device name"
                    autofocus
                  />
                </form>
              }
            >
              <button
                class="pill"
                type="button"
                title="Change device name"
                onClick={() => {
                  setDeviceInput(deviceName());
                  setEditingDevice(true);
                }}
              >
                {deviceName()}
              </button>
            </Show>

            <button class="btn btn-ghost" type="button" onClick={() => void openShortcuts()}>
              Shortcuts
            </button>

            <Show when={authRequired()}>
              <button class="btn btn-ghost" type="button" onClick={handleLogout}>
                Lock
              </button>
            </Show>
          </div>
        </header>

        <section class="composer">
          <textarea
            placeholder="Paste text, images or drop files here..."
            value={draft()}
            onInput={(e) => setDraft(e.currentTarget.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                void handleSendText();
              }
            }}
          />
          <div class="composer-bar">
            <div>
              <input
                ref={fileInputRef}
                class="sr-only"
                type="file"
                multiple
                onChange={(e) => {
                  const files = Array.from(e.currentTarget.files || []);
                  if (files.length) enqueueUploads(files);
                  e.currentTarget.value = '';
                }}
              />
              <button
                class="btn"
                type="button"
                onClick={() => fileInputRef?.click()}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                </svg>
                File
              </button>
            </div>
            <button
              class="btn btn-primary"
              type="button"
              disabled={sending() || !draft().trim()}
              onClick={() => void handleSendText()}
            >
              {sending() ? 'Sending...' : 'Send ↵'}
            </button>
          </div>
        </section>

        <Show when={error()}>
          <div class="err-banner">
            <span>{error()}</span>
            <button class="btn btn-ghost" type="button" onClick={() => setError('')}>
              ✕
            </button>
          </div>
        </Show>

        <For each={uploads()}>
          {(task) => (
            <div class="upload-item">
              <div class="upload-row">
                <span class="file-name">{task.file.name}</span>
                <div>
                  <Show when={task.error}>
                    <button class="btn btn-ghost" type="button" onClick={() => retryUpload(task.id)}>
                      Retry
                    </button>
                  </Show>
                  <button class="btn btn-ghost" type="button" onClick={() => cancelUpload(task.id)}>
                    {task.error ? 'Dismiss' : 'Cancel'}
                  </button>
                </div>
              </div>
              <div class="bar">
                <div
                  class={`bar-fill ${task.error ? 'bar-err' : ''}`}
                  style={{ width: `${task.error ? 100 : task.progress}%` }}
                />
              </div>
              <div class="file-meta">
                {task.error ? task.error : `${task.progress}% · ${formatBytes(task.file.size)}`}
              </div>
            </div>
          )}
        </For>

        <div class="sec-hdr">
          <h2 class="sec-title">Recent</h2>
          <Show when={items().length > 0}>
            <button
              class={`btn btn-ghost ${confirmClear() ? 'btn-danger' : ''}`}
              type="button"
              onClick={() => void handleClearAll()}
            >
              {confirmClear() ? 'Confirm clear all?' : 'Clear all'}
            </button>
          </Show>
        </div>

        <main class="list">
          <Show when={!loading()} fallback={<div class="empty">Loading...</div>}>
            <Show
              when={items().length > 0}
              fallback={<div class="empty">Nothing here yet. Paste text, an image, or drop a file.</div>}
            >
              <For each={items()}>
                {(item) => {
                  const isLong = () => (item.content?.length ?? 0) > 420 || (item.content?.split('\n').length ?? 0) > 8;
                  const isExpanded = () => expandedIds().has(item.id);
                  const trailingNewlines = () => {
                    const m = /(?:\r?\n)+$/.exec(item.content || '');
                    return m ? m[0].replace(/\r\n/g, '\n').length : 0;
                  };
                  const displayText = () => (item.content || '').replace(/(?:\r?\n)+$/, '');
                  return (
                    <article class="card">
                      <div class="card-top">
                        <span>
                          {formatRelativeTime(item.createdAt, now())}
                          {' · '}
                          {item.deviceName || (item.kind === 'text' ? 'Text' : item.kind === 'image' ? 'Image' : 'File')}
                        </span>
                        <div class="card-actions">
                          <Show when={item.kind === 'text'}>
                            <button class="btn btn-ghost" type="button" onClick={() => void handleCopy(item)}>
                              {copiedId() === item.id ? 'Copied' : 'Copy'}
                            </button>
                            <button
                              class="btn btn-ghost"
                              type="button"
                              onClick={() => {
                                setEditingId(item.id);
                                setEditDraft(item.content || '');
                              }}
                            >
                              Edit
                            </button>
                          </Show>
                          <Show when={item.kind !== 'text'}>
                            <a
                              class="btn btn-ghost"
                              href={fileUrl(room(), item.id, true)}
                              download={item.fileName || undefined}
                            >
                              Download
                            </a>
                          </Show>
                          <button
                            class="btn btn-ghost btn-danger"
                            type="button"
                            onClick={() => void handleDelete(item.id)}
                          >
                            Delete
                          </button>
                        </div>
                      </div>

                      <Show when={item.kind === 'text'}>
                        <Show
                          when={editingId() === item.id}
                          fallback={
                            <>
                              <pre class={`text-body ${isLong() && !isExpanded() ? 'text-clamped' : ''}`}>
                                {displayText()}
                                <Show when={trailingNewlines() > 0}>
                                  <span
                                    class="nl-mark"
                                    data-nl={trailingNewlines() === 1 ? '↵' : `↵×${trailingNewlines()}`}
                                    title={`Ends with ${trailingNewlines()} trailing newline${trailingNewlines() > 1 ? 's' : ''}`}
                                  />
                                </Show>
                              </pre>
                              <Show when={isLong()}>
                                <button
                                  class="btn btn-ghost"
                                  type="button"
                                  style={{ 'align-self': 'flex-start' }}
                                  onClick={() => toggleExpand(item.id)}
                                >
                                  {isExpanded() ? 'Show less' : 'Show more'}
                                </button>
                              </Show>
                            </>
                          }
                        >
                          <textarea
                            class="edit-area"
                            value={editDraft()}
                            onInput={(e) => setEditDraft(e.currentTarget.value)}
                          />
                          <div style={{ display: 'flex', gap: '8px', 'justify-content': 'flex-end' }}>
                            <button class="btn" type="button" onClick={() => setEditingId(null)}>
                              Cancel
                            </button>
                            <button
                              class="btn btn-primary"
                              type="button"
                              onClick={() => void handleSaveEdit(item.id)}
                            >
                              Save
                            </button>
                          </div>
                        </Show>
                      </Show>

                      <Show when={item.kind === 'image'}>
                        <div class="img-wrap">
                          <img
                            class="thumb"
                            src={item.hasThumb ? thumbUrl(room(), item.id) : fileUrl(room(), item.id)}
                            alt={item.fileName || 'Image'}
                            loading="lazy"
                            decoding="async"
                            onClick={() => setLightboxItem(item)}
                          />
                          <div class="file-meta">
                            {item.fileName} · {formatBytes(item.fileSize)}
                            {item.expiresAt ? ` · ${formatExpiry(item.expiresAt, now())}` : ''}
                          </div>
                        </div>
                      </Show>

                      <Show when={item.kind === 'file'}>
                        <div class="file-row">
                          <div class="file-info">
                            <span class="file-name">{item.fileName}</span>
                            <span class="file-meta">
                              {formatBytes(item.fileSize)}
                              {item.expiresAt ? ` · ${formatExpiry(item.expiresAt, now())}` : ''}
                            </span>
                          </div>
                          <a
                            class="btn"
                            href={fileUrl(room(), item.id, true)}
                            download={item.fileName || undefined}
                          >
                            Save
                          </a>
                        </div>
                      </Show>
                    </article>
                  );
                }}
              </For>

              <Show when={hasMore()}>
                <button
                  class="btn"
                  type="button"
                  disabled={loadingMore()}
                  onClick={() => void handleLoadMore()}
                >
                  {loadingMore() ? 'Loading...' : 'Load older'}
                </button>
              </Show>
            </Show>
          </Show>
        </main>

        <footer class="footer">
          <span class="status">
            <span
              class={`dot ${
                syncMode() === 'live'
                  ? 'dot-live'
                  : syncMode() === 'polling'
                    ? 'dot-poll'
                    : syncMode() === 'offline'
                      ? 'dot-off'
                      : ''
              }`}
            />
            {statusLabel()}
          </span>
          <span>Files expire after {expireDays()} days</span>
        </footer>
      </Show>

      <Show when={dragging()}>
        <div class="drop-mask">Drop files to upload to /{room()}</div>
      </Show>

      <Show when={showShortcuts()}>
        <div class="modal-mask" onClick={() => setShowShortcuts(false)}>
          <div class="modal" onClick={(e) => e.stopPropagation()}>
            <div class="hdr">
              <strong style={{ 'font-size': '16px' }}>Apple Shortcuts (iOS / macOS)</strong>
              <button class="btn btn-ghost" type="button" onClick={() => setShowShortcuts(false)}>
                ✕
              </button>
            </div>
            <div class="file-meta">
              Scan with iPhone Camera or download directly. Enter server password when importing.
            </div>
            <For each={APPLE_SHORTCUTS}>
              {(sc) => {
                const isReady = () => readyShortcuts().has(sc.file);
                return (
                  <div class="sc-card">
                    <div class="file-info" style={{ flex: 1 }}>
                      <span class="file-name">{sc.title}</span>
                      <span class="file-meta">{sc.desc}</span>
                      <Show
                        when={isReady()}
                        fallback={<span class="file-meta">Not signed yet (run shortcuts/apple/build.sh on macOS)</span>}
                      >
                        <div style={{ display: 'flex', gap: '6px', 'margin-top': '6px', 'flex-wrap': 'wrap' }}>
                          <a class="btn" href={`/shortcuts/${sc.file}`} download={sc.file}>
                            Download
                          </a>
                          <button
                            class="btn btn-ghost"
                            type="button"
                            onClick={() => void copyShortcutUrl(sc.file)}
                          >
                            {copiedShortcut() === sc.file ? 'Copied' : 'Copy link'}
                          </button>
                        </div>
                      </Show>
                    </div>
                    <Show when={isReady()}>
                      <img
                        class="sc-qr"
                        src={`/api/shortcuts/qr?file=${encodeURIComponent(sc.file)}`}
                        alt={`QR for ${sc.title}`}
                        loading="lazy"
                        onClick={() => setZoomQrFile(sc.file)}
                      />
                    </Show>
                  </div>
                );
              }}
            </For>
          </div>
        </div>
      </Show>

      <Show when={zoomQrFile()}>
        {(file) => (
          <div class="lightbox" onClick={() => setZoomQrFile('')}>
            <div class="qr-zoom" onClick={(e) => e.stopPropagation()}>
              <img src={`/api/shortcuts/qr?file=${encodeURIComponent(file())}`} alt={file()} />
              <strong style={{ 'font-size': '14px' }}>{file().replace(/\.shortcut$/, '')}</strong>
              <span style={{ 'font-size': '11.5px', color: '#475569', 'word-break': 'break-all' }}>
                {location.origin}/shortcuts/{file()}
              </span>
            </div>
            <button class="btn" type="button" onClick={() => setZoomQrFile('')}>
              Close
            </button>
          </div>
        )}
      </Show>

      <Show when={lightboxItem()}>
        {(img) => (
          <div class="lightbox" onClick={() => setLightboxItem(null)}>
            <img
              src={fileUrl(room(), img().id)}
              alt={img().fileName || 'Image'}
              onClick={(e) => e.stopPropagation()}
            />
            <div style={{ display: 'flex', gap: '10px' }} onClick={(e) => e.stopPropagation()}>
              <a
                class="btn btn-primary"
                href={fileUrl(room(), img().id, true)}
                download={img().fileName || undefined}
              >
                Download ({formatBytes(img().fileSize)})
              </a>
              <button class="btn" type="button" onClick={() => setLightboxItem(null)}>
                Close
              </button>
            </div>
          </div>
        )}
      </Show>
    </div>
  );
}
