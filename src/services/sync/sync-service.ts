import { CONFIG } from '../../config';
import { createLogger } from '../../utils/logger';
import { StorageService } from '../storage-service';
import {
  accountMap,
  mergeSyncData,
  parseSyncDocument,
  sameValue,
  serializeSyncDocument,
  shareableSources,
  toLocalMap,
  toPortableMap,
  type AccountMap,
  type SyncData,
} from './sync-data';
import {
  createWebDavTransport,
  resolveSyncUrl,
  SyncError,
  type SyncFailure,
  type SyncTransport,
} from './webdav-client';

const log = createLogger('Sync');

export interface SyncConfig {
  url: string;
  username: string;
  password: string;
  /** Share playlists and Xtream accounts, credentials included. */
  includeSources: boolean;
}

export type SyncState = 'off' | 'syncing' | 'ok' | 'error';

export interface SyncStatus {
  state: SyncState;
  /** Last successful sync, epoch ms; 0 when there was none. */
  lastSyncAt: number;
  failure?: SyncFailure;
}

export interface SyncChanges {
  favorites: boolean;
  customization: boolean;
  catalog: boolean;
  sources: boolean;
}

const EMPTY_CONFIG: SyncConfig = { url: '', username: '', password: '', includeSources: false };

export function noChanges(): SyncChanges {
  return { favorites: false, customization: false, catalog: false, sources: false };
}

function anyChange(changes: SyncChanges): boolean {
  return changes.favorites || changes.customization || changes.catalog || changes.sources;
}

export function getSyncConfig(): SyncConfig {
  const stored = StorageService.get<Partial<SyncConfig> | null>('sync_config', null);
  if (!stored || typeof stored !== 'object') return { ...EMPTY_CONFIG };
  return {
    url: typeof stored.url === 'string' ? stored.url : '',
    username: typeof stored.username === 'string' ? stored.username : '',
    password: typeof stored.password === 'string' ? stored.password : '',
    includeSources: stored.includeSources === true,
  };
}

function localData(accounts: AccountMap, includeSources: boolean): SyncData {
  const data: SyncData = {
    favorites: StorageService.getFavorites(),
    channelCustomization: StorageService.getChannelCustomization(),
    watchlist: toPortableMap(StorageService.getAllWatchlist(), accounts),
    marks: toPortableMap(StorageService.getAllCatalogMarks(), accounts),
    resume: toPortableMap(StorageService.getAllResume(), accounts),
  };
  if (includeSources) {
    data.sources = shareableSources(StorageService.getPlaylists(), StorageService.getManualEpgSources());
  }
  return data;
}

// Writes what the merge changed; everything else is left as it is.
function applyData(merged: SyncData, local: SyncData, includeSources: boolean): SyncChanges {
  const changes = noChanges();
  if (!sameValue(merged.favorites, local.favorites)) {
    StorageService.setFavorites(merged.favorites);
    changes.favorites = true;
  }
  if (!sameValue(merged.channelCustomization, local.channelCustomization)) {
    if (merged.channelCustomization) StorageService.setChannelCustomization(merged.channelCustomization);
    else StorageService.clearChannelCustomization();
    changes.customization = true;
  }
  if (includeSources && merged.sources && !sameValue(merged.sources, local.sources)) {
    const uploads = StorageService.getPlaylists().filter(pl => pl.source === 'upload');
    const uploadIds = new Set(uploads.map(pl => pl.id));
    // A guide tied only to this TV's uploads stays with them.
    const uploadGuides = StorageService.getManualEpgSources().filter(source =>
      source.playlistIds.length && source.playlistIds.every(id => uploadIds.has(id)));
    StorageService.setPlaylists([...merged.sources.playlists, ...uploads]);
    StorageService.setManualEpgSources([...merged.sources.manualEpgSources, ...uploadGuides]);
    changes.sources = true;
  }
  const accounts = accountMap(StorageService.getPlaylists());
  const watchlist = toLocalMap(merged.watchlist, accounts);
  if (!sameValue(watchlist, StorageService.getAllWatchlist())) {
    StorageService.replaceAllWatchlist(watchlist);
    changes.catalog = true;
  }
  const marks = toLocalMap(merged.marks, accounts);
  if (!sameValue(marks, StorageService.getAllCatalogMarks())) {
    StorageService.replaceAllCatalogMarks(marks);
    changes.catalog = true;
  }
  const resume = toLocalMap(merged.resume, accounts);
  if (!sameValue(resume, StorageService.getAllResume())) {
    StorageService.replaceAllResume(resume);
    changes.catalog = true;
  }
  return changes;
}

export interface SyncServiceOptions {
  transport?: (config: SyncConfig, url: string) => SyncTransport;
  now?: () => number;
}

export class SyncEngine {
  private running: Promise<SyncStatus> | null = null;
  private again = false;
  private status: SyncStatus;
  private readonly listeners: ((status: SyncStatus) => void)[] = [];
  private onApplied: ((changes: SyncChanges) => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly makeTransport: (config: SyncConfig, url: string) => SyncTransport;
  private readonly now: () => number;

  constructor(options: SyncServiceOptions = {}) {
    this.makeTransport = options.transport
      ?? ((config, url) => createWebDavTransport(url, config.username, config.password));
    this.now = options.now ?? (() => Date.now());
    this.status = { state: 'off', lastSyncAt: 0 };
  }

  getConfig(): SyncConfig {
    return getSyncConfig();
  }

  /** A different file starts over: what this TV agreed with the old one no longer applies. */
  setConfig(config: SyncConfig): void {
    const previous = getSyncConfig();
    const next: SyncConfig = {
      url: config.url.trim(),
      username: config.username.trim(),
      password: config.password,
      includeSources: config.includeSources,
    };
    if (sameValue(previous, next)) return;
    if (previous.url !== next.url || previous.username !== next.username) {
      StorageService.remove('sync_base');
      StorageService.remove('sync_etag');
      StorageService.remove('sync_last_ok');
    } else if (next.includeSources && !previous.includeSources) {
      // This TV never shared its sources, so its own differing from the file's
      // is not a deletion; the next sync takes the file's.
      const base = StorageService.get<SyncData | null>('sync_base', null);
      if (base?.sources) {
        delete base.sources;
        StorageService.set('sync_base', base);
        // A 304 would stand in the trimmed base for the file.
        StorageService.remove('sync_etag');
      }
    }
    StorageService.set('sync_config', next);
    if (!next.url) this.setStatus({ state: 'off', lastSyncAt: 0 });
  }

  getStatus(): SyncStatus {
    if (!getSyncConfig().url) return { state: 'off', lastSyncAt: 0 };
    const lastSyncAt = this.status.lastSyncAt || StorageService.get<number>('sync_last_ok', 0);
    return { ...this.status, state: this.status.state === 'off' ? 'ok' : this.status.state, lastSyncAt };
  }

  subscribe(listener: (status: SyncStatus) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  }

  /** Syncs now, then every interval, on return to the foreground, and on leaving it. */
  start(onApplied: (changes: SyncChanges) => void, blocked: () => boolean = () => false): void {
    this.onApplied = onApplied;
    const background = (): void => {
      if (!blocked()) void this.sync();
    };
    if (this.timer === null) {
      this.timer = setInterval(background, CONFIG.SYNC.INTERVAL_MS);
      document.addEventListener('visibilitychange', background);
    }
    background();
  }

  /** One sync at a time; a request during one runs once more after it. */
  sync(): Promise<SyncStatus> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const run = async (): Promise<SyncStatus> => {
      let status: SyncStatus;
      do {
        this.again = false;
        status = await this.syncOnce();
      } while (this.again);
      return status;
    };
    this.running = run().then((status) => {
      this.running = null;
      return status;
    }, (error: unknown) => {
      this.running = null;
      throw error;
    });
    return this.running;
  }

  private setStatus(status: SyncStatus): void {
    this.status = status;
    for (const listener of this.listeners.slice()) listener(this.getStatus());
  }

  private async syncOnce(): Promise<SyncStatus> {
    const config = getSyncConfig();
    if (!config.url) {
      this.setStatus({ state: 'off', lastSyncAt: 0 });
      return this.getStatus();
    }
    const url = resolveSyncUrl(config.url);
    if (!url) return this.fail(new SyncError('url'));
    this.setStatus({ ...this.status, state: 'syncing', failure: undefined });
    const transport = this.makeTransport(config, url);
    const changes = noChanges();
    try {
      for (let attempt = 0; attempt < CONFIG.SYNC.MAX_ATTEMPTS; attempt++) {
        const base = StorageService.get<SyncData | null>('sync_base', null);
        const etag = base ? StorageService.get<string | null>('sync_etag', null) : null;
        const accounts = accountMap(StorageService.getPlaylists());
        const local = localData(accounts, config.includeSources);
        const result = await transport.get(etag);
        let remote: SyncData | null;
        let remoteEtag: string | null;
        if (result.status === 304) {
          remote = base;
          remoteEtag = etag;
        } else if (result.status === 404) {
          remote = null;
          remoteEtag = null;
        } else {
          remote = parseSyncDocument(result.text);
          // Never overwrite a file this version cannot read.
          if (!remote) throw new SyncError('invalid');
          remoteEtag = result.etag;
        }
        const merged = mergeSyncData(base, local, remote, {
          includeSources: config.includeSources,
          isLocalAccount: portable => accounts.toLocal(portable) !== null,
        });
        const applied = applyData(merged, local, config.includeSources);
        changes.favorites = changes.favorites || applied.favorites;
        changes.customization = changes.customization || applied.customization;
        changes.catalog = changes.catalog || applied.catalog;
        changes.sources = changes.sources || applied.sources;
        let nextEtag = remoteEtag;
        if (!remote || !sameValue(merged, remote)) {
          try {
            nextEtag = await transport.put(serializeSyncDocument(merged, this.now()), remoteEtag);
          } catch (error) {
            // Another TV wrote first: read its file and merge again.
            if (error instanceof SyncError && error.failure === 'conflict') continue;
            throw error;
          }
        }
        StorageService.set('sync_base', merged);
        if (nextEtag) StorageService.set('sync_etag', nextEtag);
        else StorageService.remove('sync_etag');
        const at = this.now();
        StorageService.set('sync_last_ok', at);
        this.finish(changes);
        this.setStatus({ state: 'ok', lastSyncAt: at });
        return this.getStatus();
      }
      throw new SyncError('conflict');
    } catch (error) {
      this.finish(changes);
      return this.fail(error);
    }
  }

  private finish(changes: SyncChanges): void {
    if (!anyChange(changes)) return;
    log.info(
      'Applied changes from the sync file',
      'event=sync.applied',
      `favorites=${String(changes.favorites)}`,
      `channels=${String(changes.customization)}`,
      `catalog=${String(changes.catalog)}`,
      `sources=${String(changes.sources)}`,
    );
    this.onApplied?.(changes);
  }

  private fail(error: unknown): SyncStatus {
    const failure = error instanceof SyncError ? error.failure : 'network';
    const status = error instanceof SyncError ? error.status : 0;
    log.warn(
      'Sync failed',
      'event=sync.failed',
      `reason=${failure}`,
      `status=${String(status)}`,
    );
    this.setStatus({ state: 'error', lastSyncAt: this.status.lastSyncAt, failure });
    return this.getStatus();
  }
}

export const SyncService = new SyncEngine();
