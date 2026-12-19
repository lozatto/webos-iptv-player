// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StorageService } from '../storage-service';
import { CONFIG } from '../../config';
import type { PlaylistEntry, ResumeEntry } from '../../types';
import { SyncEngine, type SyncConfig } from './sync-service';
import { SyncError, type GetResult, type SyncTransport } from './webdav-client';
import { parseSyncDocument } from './sync-data';

const logs = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock('../../utils/logger', () => ({
  createLogger: () => ({ info: logs.info, warn: logs.warn, error: vi.fn(), debug: vi.fn() }),
}));

class FakeServer {
  text: string | null = null;
  etag = 0;
  puts = 0;
  beforePut: (() => void) | null = null;

  transport(): SyncTransport {
    return {
      get: (etag): Promise<GetResult> => {
        if (this.text === null) return Promise.resolve({ status: 404 });
        if (etag === `"${String(this.etag)}"`) return Promise.resolve({ status: 304 });
        return Promise.resolve({ status: 200, text: this.text, etag: `"${String(this.etag)}"` });
      },
      put: (body, etag) => {
        const hook = this.beforePut;
        this.beforePut = null;
        hook?.();
        if (etag !== null && etag !== `"${String(this.etag)}"`) return Promise.reject(new SyncError('conflict', 412));
        this.text = body;
        this.etag++;
        this.puts++;
        return Promise.resolve(`"${String(this.etag)}"`);
      },
    };
  }
}

const CONFIG_A: SyncConfig = { url: 'http://host/dav/iptv-sync.json', username: 'u', password: 'p', includeSources: false };

// Each TV keeps its own localStorage; switching swaps it in.
const tvs: Record<string, Record<string, string>> = {};
let current = '';
function useTv(name: string): void {
  if (current) {
    const saved: Record<string, string> = {};
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)!;
      saved[key] = localStorage.getItem(key)!;
    }
    tvs[current] = saved;
  }
  localStorage.clear();
  const next = tvs[name] ?? {};
  for (const key of Object.keys(next)) localStorage.setItem(key, next[key]);
  current = name;
}

function xtream(id: string): PlaylistEntry {
  return { id, name: 'Alpha', url: 'http://host', source: 'xtream', xtream: { username: 'user', password: 'pw' } };
}

function resume(accountId: string, position: number, updatedAt: number): ResumeEntry {
  return { accountId, kind: 'vod', itemId: '7', name: 'Alpha', poster: '', ext: 'mp4', position, duration: 6000, updatedAt };
}

describe('SyncEngine', () => {
  let server: FakeServer;
  let engine: SyncEngine;

  beforeEach(() => {
    for (const key of Object.keys(tvs)) delete tvs[key];
    current = '';
    localStorage.clear();
    logs.info.mockClear();
    logs.warn.mockClear();
    server = new FakeServer();
    engine = new SyncEngine({ transport: () => server.transport(), now: () => 1000 });
  });

  it('is off without a URL', async () => {
    expect((await engine.sync()).state).toBe('off');
    expect(server.puts).toBe(0);
  });

  it('creates the file and shares favorites between two TVs', async () => {
    useTv('a');
    engine.setConfig(CONFIG_A);
    StorageService.setFavorites(['ch1']);
    expect((await engine.sync()).state).toBe('ok');
    expect(parseSyncDocument(server.text!)!.favorites).toEqual(['ch1']);

    useTv('b');
    engine.setConfig(CONFIG_A);
    StorageService.setFavorites(['ch2']);
    await engine.sync();
    expect(StorageService.getFavorites()).toEqual(['ch1', 'ch2']);

    useTv('a');
    await engine.sync();
    expect(StorageService.getFavorites()).toEqual(['ch1', 'ch2']);
  });

  it('spreads a removal to the other TV', async () => {
    useTv('a');
    engine.setConfig(CONFIG_A);
    StorageService.setFavorites(['ch1', 'ch2']);
    await engine.sync();
    useTv('b');
    engine.setConfig(CONFIG_A);
    await engine.sync();
    StorageService.setFavorites(['ch2']);
    await engine.sync();

    useTv('a');
    await engine.sync();
    expect(StorageService.getFavorites()).toEqual(['ch2']);
  });

  it('skips the write when nothing changed', async () => {
    useTv('a');
    engine.setConfig(CONFIG_A);
    StorageService.setFavorites(['ch1']);
    await engine.sync();
    await engine.sync();
    expect(server.puts).toBe(1);
  });

  it('merges again when another TV wrote first', async () => {
    useTv('a');
    engine.setConfig(CONFIG_A);
    StorageService.setFavorites(['ch1']);
    await engine.sync();

    // Another TV adds ch9 between this TV's read and its write.
    StorageService.setFavorites(['ch1', 'ch2']);
    server.beforePut = () => {
      const doc = JSON.parse(server.text!) as { data: { favorites: string[] } };
      doc.data.favorites.push('ch9');
      server.text = JSON.stringify(doc);
      server.etag++;
    };
    expect((await engine.sync()).state).toBe('ok');
    expect(StorageService.getFavorites()).toEqual(['ch1', 'ch9', 'ch2']);
    expect(parseSyncDocument(server.text!)!.favorites).toEqual(['ch1', 'ch9', 'ch2']);
  });

  it('carries resume points across TVs whose account ids differ', async () => {
    useTv('a');
    engine.setConfig(CONFIG_A);
    StorageService.setPlaylists([xtream('plA')]);
    StorageService.setResume(resume('plA', 1800, 5));
    await engine.sync();

    useTv('b');
    engine.setConfig(CONFIG_A);
    StorageService.setPlaylists([xtream('plB')]);
    await engine.sync();
    expect(StorageService.getResume('plB', 'vod', '7')?.position).toBe(1800);
  });

  it('keeps entries of an account this TV lacks in the file', async () => {
    useTv('a');
    engine.setConfig(CONFIG_A);
    StorageService.setPlaylists([xtream('plA')]);
    StorageService.setResume(resume('plA', 1800, 5));
    await engine.sync();

    useTv('b');
    engine.setConfig(CONFIG_A);
    StorageService.setFavorites(['ch1']);
    await engine.sync();
    expect(Object.keys(parseSyncDocument(server.text!)!.resume)).toEqual(['xtream:http://host|user|vod|7']);
  });

  it('never overwrites a file it cannot read', async () => {
    useTv('a');
    engine.setConfig(CONFIG_A);
    server.text = '{"something":"else"}';
    const status = await engine.sync();
    expect(status).toMatchObject({ state: 'error', failure: 'invalid' });
    expect(server.text).toBe('{"something":"else"}');
    expect(logs.warn).toHaveBeenCalledWith('Sync failed', 'event=sync.failed', 'reason=invalid', 'status=0');
  });

  it('reports what it applied', async () => {
    useTv('a');
    engine.setConfig(CONFIG_A);
    StorageService.setFavorites(['ch1']);
    await engine.sync();
    useTv('b');
    engine.setConfig(CONFIG_A);
    const applied = vi.fn();
    engine.start(applied);
    await engine.sync();
    expect(applied).toHaveBeenCalledWith({ favorites: true, customization: false, catalog: false, sources: false });
    expect(logs.info).toHaveBeenCalledWith(
      'Applied changes from the sync file',
      'event=sync.applied',
      'favorites=true',
      'channels=false',
      'catalog=false',
      'sources=false',
    );
  });

  it('shares sources only when asked, keeping uploads on the TV', async () => {
    useTv('a');
    engine.setConfig({ ...CONFIG_A, includeSources: true });
    StorageService.setPlaylists([
      { id: 'p1', name: 'Alpha', url: 'http://host/a', source: 'url' },
      { id: 'u1', name: 'Bravo', url: 'http://host/u', source: 'upload' },
    ]);
    await engine.sync();

    useTv('b');
    engine.setConfig(CONFIG_A);
    StorageService.setPlaylists([{ id: 'u2', name: 'Charlie', url: 'http://host/c', source: 'upload' }]);
    await engine.sync();
    expect(StorageService.getPlaylists().map(pl => pl.id)).toEqual(['u2']);

    engine.setConfig({ ...CONFIG_A, includeSources: true });
    await engine.sync();
    expect(StorageService.getPlaylists().map(pl => pl.id)).toEqual(['p1', 'u2']);
  });

  it('waits while the channel list is being edited', async () => {
    useTv('a');
    engine.setConfig(CONFIG_A);
    StorageService.setFavorites(['ch1']);
    engine.start(vi.fn(), () => true);
    await Promise.resolve();
    expect(server.puts).toBe(0);
  });

  it('starts over when the file changes', async () => {
    useTv('a');
    engine.setConfig(CONFIG_A);
    StorageService.setFavorites(['ch1']);
    await engine.sync();
    expect(StorageService.get('sync_base', null)).not.toBeNull();
    engine.setConfig({ ...CONFIG_A, url: 'http://host/other.json' });
    expect(StorageService.get('sync_base', null)).toBeNull();
  });

  it('stops after repeated conflicts', async () => {
    useTv('a');
    engine.setConfig(CONFIG_A);
    StorageService.setFavorites(['ch1']);
    await engine.sync();
    const transport = server.transport();
    const always: SyncTransport = {
      get: () => transport.get(null),
      put: () => Promise.reject(new SyncError('conflict', 412)),
    };
    const racing = new SyncEngine({ transport: () => always });
    StorageService.setFavorites(['ch1', 'ch2']);
    expect(await racing.sync()).toMatchObject({ state: 'error', failure: 'conflict' });
    expect(CONFIG.SYNC.MAX_ATTEMPTS).toBeGreaterThan(1);
  });
});
