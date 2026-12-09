import type { AppConfig } from '../../shared/types';

export interface Env {
  ASSETS?: Fetcher;
  DB: D1Database;
  BUCKET: R2Bucket;
  ROOM_HUB: DurableObjectNamespace;
  AUTH_PASSWORD?: string;
  MAX_TEXT_LENGTH?: string;
  MAX_FILE_SIZE?: string;
  FILE_EXPIRE_SECONDS?: string;
  FILE_TOTAL_LIMIT?: string;
  DEFAULT_PAGE_SIZE?: string;
}

export const R2_MULTIPART_CHUNK_SIZE = 5 * 1024 * 1024; // 5 MiB (R2 minimum part size)

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function getAppConfig(env: Env): AppConfig {
  return {
    maxTextLength: parsePositiveInt(env.MAX_TEXT_LENGTH, 100_000),
    maxFileSize: parsePositiveInt(env.MAX_FILE_SIZE, 100 * 1024 * 1024),
    fileExpireSeconds: parsePositiveInt(env.FILE_EXPIRE_SECONDS, 7 * 24 * 60 * 60),
    chunkSize: R2_MULTIPART_CHUNK_SIZE,
  };
}

export function getTotalFileLimit(env: Env): number {
  const n = Number(env.FILE_TOTAL_LIMIT);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 8 * 1024 * 1024 * 1024;
}

export function getDefaultPageSize(env: Env): number {
  return Math.min(50, Math.max(1, parsePositiveInt(env.DEFAULT_PAGE_SIZE, 10)));
}
