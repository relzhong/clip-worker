export type ItemKind = 'text' | 'image' | 'file';

export interface ClipItem {
  id: number;
  room: string;
  revision: number;
  kind: ItemKind;
  content: string | null;
  fileName: string | null;
  mimeType: string | null;
  fileSize: number;
  hasThumb: boolean;
  deviceName: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
}

export interface AppConfig {
  maxTextLength: number;
  maxFileSize: number;
  fileExpireSeconds: number;
  chunkSize: number;
}

export interface BootstrapResponse {
  authRequired: boolean;
  authenticated: boolean;
  room: string;
  revision: number;
  items: ClipItem[];
  hasMore: boolean;
  nextBeforeId: number | null;
  config: AppConfig;
}

export interface ItemsPageResponse {
  room: string;
  items: ClipItem[];
  hasMore: boolean;
  nextBeforeId: number | null;
}

export interface ChangesResponse {
  room: string;
  revision: number;
  reset: boolean;
  items: ClipItem[];
  deletedIds: number[];
}

export interface MultipartInitResponse {
  uploadToken: string;
  partSize: number;
  totalParts: number;
}

export interface MultipartPartResult {
  partNumber: number;
  etag: string;
}

export interface WsServerMessage {
  type: 'connected' | 'changed';
  revision?: number;
}
