import { CONFIG } from '../../config';
import { FetchTextError, fetchWithTimeout } from '../../utils/fetch-helper';

export type SyncFailure =
  | 'url'
  | 'auth'
  | 'network'
  | 'timeout'
  | 'http'
  | 'invalid'
  | 'too_large'
  | 'conflict';

export class SyncError extends Error {
  constructor(public readonly failure: SyncFailure, public readonly status = 0) {
    super(`Sync failed: ${failure}${status ? ` (${String(status)})` : ''}`);
    this.name = 'SyncError';
  }
}

export type GetResult =
  | { status: 200; text: string; etag: string | null }
  | { status: 304 }
  | { status: 404 };

export interface SyncTransport {
  get(etag: string | null): Promise<GetResult>;
  /** Resolves with the new ETag, or null when the server sends none. */
  put(body: string, etag: string | null): Promise<string | null>;
}

export const DEFAULT_SYNC_FILE = 'iptv-sync.json';

/** The file URL a typed address points at; a folder gets the default file name. */
export function resolveSyncUrl(input: string): string | null {
  const url = input.trim();
  if (!/^https?:\/\/[^/\s]+/i.test(url) || /\s/.test(url)) return null;
  return url.endsWith('/') ? url + DEFAULT_SYNC_FILE : url;
}

function basicAuth(username: string, password: string): string | null {
  if (!username && !password) return null;
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return `Basic ${btoa(binary)}`;
}

// A weak validator never matches If-Match, so it would fail every write.
function strongEtag(etag: string | null): string | null {
  return etag && !/^W\//.test(etag) ? etag : null;
}

function failureOf(error: unknown): SyncError {
  if (error instanceof SyncError) return error;
  if (error instanceof FetchTextError) {
    if (error.code === 'timeout' || error.code === 'aborted') return new SyncError('timeout');
    if (error.code === 'too_large') return new SyncError('too_large');
    if (error.status === 401 || error.status === 403) return new SyncError('auth', error.status);
    if (error.status === 412) return new SyncError('conflict', error.status);
    return new SyncError('http', error.status);
  }
  return new SyncError('network');
}

function statusOf(error: unknown): number {
  return error instanceof FetchTextError && error.code === 'http' ? error.status : 0;
}

/** A plain WebDAV (or any GET/PUT HTTP) file, with optional Basic auth. */
export function createWebDavTransport(url: string, username: string, password: string): SyncTransport {
  const auth = basicAuth(username, password);
  const headers = (extra: Record<string, string>): Record<string, string> => {
    const all: Record<string, string> = { 'Cache-Control': 'no-cache', ...extra };
    if (auth) all.Authorization = auth;
    return all;
  };

  const put = async (body: string, etag: string | null): Promise<string | null> => {
    const ifMatch = strongEtag(etag);
    const response = await fetchWithTimeout(url, {
      method: 'PUT',
      headers: headers({
        'Content-Type': 'application/json',
        ...(ifMatch ? { 'If-Match': ifMatch } : {}),
      }),
      body,
    }, CONFIG.SYNC.TIMEOUT_MS);
    return response.headers.get('ETag');
  };

  // WebDAV answers a PUT into a missing folder with 409; create the folders once.
  const makeFolders = async (): Promise<void> => {
    const match = /^(https?:\/\/[^/]+)(\/.*)?$/i.exec(url);
    if (!match) return;
    const parts = (match[2] ?? '/').split('/').filter(Boolean).slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      try {
        await fetchWithTimeout(`${match[1]}/${parts.slice(0, i).join('/')}/`, {
          method: 'MKCOL',
          headers: headers({}),
        }, CONFIG.SYNC.TIMEOUT_MS);
      } catch (error) {
        const status = statusOf(error);
        if (status === 401 || status === 403) throw failureOf(error);
        // 405: the folder already exists.
      }
    }
  };

  return {
    async get(etag) {
      try {
        const response = await fetchWithTimeout(url, {
          headers: headers(etag ? { 'If-None-Match': etag } : {}),
        }, CONFIG.SYNC.TIMEOUT_MS);
        const text = await response.text();
        if (text.length > CONFIG.SYNC.MAX_BYTES) throw new SyncError('too_large');
        return { status: 200, text, etag: response.headers.get('ETag') };
      } catch (error) {
        const status = statusOf(error);
        if (status === 304) return { status: 304 };
        if (status === 404) return { status: 404 };
        throw failureOf(error);
      }
    },
    async put(body, etag) {
      try {
        return await put(body, etag);
      } catch (error) {
        if (statusOf(error) !== 409) throw failureOf(error);
      }
      await makeFolders();
      try {
        return await put(body, etag);
      } catch (error) {
        throw failureOf(error);
      }
    },
  };
}
