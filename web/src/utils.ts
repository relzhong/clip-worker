export function parseRoomFromPath(pathname: string): string {
  const seg = pathname.replace(/^\/+|\/+$/g, '').split('/')[0] || '';
  if (!seg || seg === 'api') return 'default';
  try {
    const decoded = decodeURIComponent(seg).trim();
    return decoded.slice(0, 64).replace(/[^a-zA-Z0-9._-]/g, '-') || 'default';
  } catch {
    return 'default';
  }
}

export function roomToPath(room: string): string {
  return room === 'default' ? '/' : `/${encodeURIComponent(room)}`;
}

export function inferDefaultDeviceName(): string {
  const ua = navigator.userAgent || '';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'Web';
}

const DEVICE_STORAGE_KEY = 'clip_device_name';

export function loadDeviceName(): string {
  try {
    const saved = localStorage.getItem(DEVICE_STORAGE_KEY)?.trim();
    if (saved) return saved.slice(0, 40);
  } catch {
    // ignore storage errors
  }
  return inferDefaultDeviceName();
}

export function saveDeviceName(name: string): string {
  const cleaned = name.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40) || inferDefaultDeviceName();
  try {
    localStorage.setItem(DEVICE_STORAGE_KEY, cleaned);
  } catch {
    // ignore
  }
  return cleaned;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

export function formatRelativeTime(ts: number, now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 45) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

export function formatExpiry(expiresAt: number | null, now = Date.now()): string {
  if (!expiresAt) return '';
  const diffSec = expiresAt - now;
  if (diffSec <= 0) return 'Expired';
  const hours = Math.ceil(diffSec / (3600 * 1000));
  if (hours < 24) return `Expires in ${hours}h`;
  const days = Math.ceil(hours / 24);
  return `Expires in ${days}d`;
}

export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
