import { CONFIG } from '../../config';
import type {
  CatalogMark,
  ChannelCustomization,
  ChannelOverride,
  GroupOverride,
  ManualEpgSource,
  PlaylistEntry,
  ResumeEntry,
  WatchlistEntry,
} from '../../types';
import { normalizeXtreamBaseUrl, normalizeXtreamLiveOutputPreference } from '../../utils/xtream-url';
import { normalizeLiveCategoryFilter } from '../../utils/xtream-category-filter';

export const SYNC_FORMAT = 'webos-iptv-sync';
export const SYNC_VERSION = 1;

export interface SyncSources {
  playlists: PlaylistEntry[];
  manualEpgSources: ManualEpgSource[];
}

// Catalog maps are keyed `${account}|${kind}|${itemId}`, where `account` is
// portable: the same Xtream login reads the same on every TV, whatever
// playlist id each TV gave it.
export interface SyncData {
  favorites: string[];
  channelCustomization: ChannelCustomization | null;
  watchlist: Record<string, WatchlistEntry>;
  marks: Record<string, CatalogMark>;
  resume: Record<string, ResumeEntry>;
  sources?: SyncSources;
}

export interface SyncDocument {
  format: typeof SYNC_FORMAT;
  version: typeof SYNC_VERSION;
  updatedAt: number;
  data: SyncData;
}

export function emptySyncData(): SyncData {
  return { favorites: [], channelCustomization: null, watchlist: {}, marks: {}, resume: {} };
}

// ---------------------------------------------------------------------------
// Equality

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) out[key] = canonical(item);
    }
    return out;
  }
  return value;
}

export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

// ---------------------------------------------------------------------------
// Accounts

export interface AccountMap {
  toPortable(accountId: string): string;
  toLocal(portable: string): string | null;
}

function portableAccount(pl: PlaylistEntry): string {
  if (pl.source === 'xtream' && pl.xtream) {
    return `xtream:${normalizeXtreamBaseUrl(pl.url)}|${pl.xtream.username}`;
  }
  return `id:${pl.id}`;
}

export function accountMap(playlists: PlaylistEntry[]): AccountMap {
  const toPortable = new Map<string, string>();
  const toLocal = new Map<string, string>();
  for (const pl of playlists) {
    const portable = portableAccount(pl);
    toPortable.set(pl.id, portable);
    if (!toLocal.has(portable)) toLocal.set(portable, pl.id);
    if (!toLocal.has(`id:${pl.id}`)) toLocal.set(`id:${pl.id}`, pl.id);
  }
  return {
    toPortable: id => toPortable.get(id) ?? `id:${id}`,
    toLocal: portable => toLocal.get(portable) ?? null,
  };
}

interface AccountEntry { accountId: string; kind: string; itemId: string }

export function toPortableMap<T extends AccountEntry>(
  all: Record<string, T>,
  accounts: AccountMap,
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(all)) {
    const entry = all[key];
    const account = accounts.toPortable(entry.accountId);
    out[`${account}|${entry.kind}|${entry.itemId}`] = { ...entry, accountId: account };
  }
  return out;
}

export function toLocalMap<T extends AccountEntry>(
  all: Record<string, T>,
  accounts: AccountMap,
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(all)) {
    const entry = all[key];
    const account = accounts.toLocal(entry.accountId);
    if (!account) continue;
    out[`${account}|${entry.kind}|${entry.itemId}`] = { ...entry, accountId: account };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Three-way merge. `base` is what this TV last agreed with the file; a side
// whose value still equals it did not change, so the other side's wins.

function stamp(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  const item = value as { updatedAt?: unknown; addedAt?: unknown };
  if (typeof item.updatedAt === 'number') return item.updatedAt;
  return typeof item.addedAt === 'number' ? item.addedAt : 0;
}

function mergeScalar<T>(base: T | undefined, local: T | undefined, remote: T | undefined): T | undefined {
  if (sameValue(local, base)) return remote;
  if (sameValue(remote, base)) return local;
  // Both changed: an edit beats a removal, the newer stamp beats the older,
  // and the file wins a tie.
  if (remote === undefined) return local;
  if (local === undefined) return remote;
  return stamp(local) > stamp(remote) ? local : remote;
}

export function mergeMap<T>(
  base: Record<string, T>,
  local: Record<string, T>,
  remote: Record<string, T>,
  isLocal: (value: T) => boolean = () => true,
): Record<string, T> {
  const out: Record<string, T> = {};
  const keys = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
  keys.forEach((key) => {
    const b = base[key];
    const r = remote[key];
    const known = b ?? r ?? local[key];
    // An entry of an account this TV lacks is never in its local view.
    const l = known !== undefined && !isLocal(known) ? b : local[key];
    const value = mergeScalar(b, l, r);
    if (value !== undefined) out[key] = value;
  });
  return out;
}

export function mergeList(base: string[], local: string[], remote: string[]): string[] {
  const baseSet = new Set(base);
  const localSet = new Set(local);
  const removed = new Set(base.filter(item => !localSet.has(item)));
  const out = remote.filter(item => !removed.has(item));
  const seen = new Set(out);
  for (const item of local) {
    if (!baseSet.has(item) && !seen.has(item)) {
      out.push(item);
      seen.add(item);
    }
  }
  return out;
}

function customizationShell(): ChannelCustomization {
  return {
    version: CONFIG.CHANNEL_CUSTOMIZATION_VERSION,
    overrides: {},
    order: [],
    groupOrder: [],
    groupOverrides: {},
    customGroups: [],
  };
}

function isEmptyCustomization(data: ChannelCustomization): boolean {
  return !Object.keys(data.overrides).length && !Object.keys(data.groupOverrides).length
    && !data.order.length && !data.groupOrder.length && !data.customGroups.length
    && !data.tidyDismissed?.length;
}

export function mergeCustomization(
  base: ChannelCustomization | null,
  local: ChannelCustomization | null,
  remote: ChannelCustomization | null,
): ChannelCustomization | null {
  if (!local && !remote) return null;
  const b = base ?? customizationShell();
  const l = local ?? customizationShell();
  const r = remote ?? customizationShell();
  const out: ChannelCustomization = {
    version: CONFIG.CHANNEL_CUSTOMIZATION_VERSION,
    overrides: mergeMap(b.overrides, l.overrides, r.overrides),
    groupOverrides: mergeMap(b.groupOverrides, l.groupOverrides, r.groupOverrides),
    order: mergeScalar(b.order, l.order, r.order) ?? [],
    groupOrder: mergeScalar(b.groupOrder, l.groupOrder, r.groupOrder) ?? [],
    customGroups: mergeScalar(b.customGroups, l.customGroups, r.customGroups) ?? [],
  };
  const tidy = mergeScalar(b.tidyDismissed ?? [], l.tidyDismissed ?? [], r.tidyDismissed ?? []);
  if (tidy?.length) out.tidyDismissed = tidy;
  return isEmptyCustomization(out) ? null : out;
}

export interface MergeOptions {
  includeSources: boolean;
  /** True for a portable account this TV has. */
  isLocalAccount: (portable: string) => boolean;
}

export function mergeSyncData(
  base: SyncData | null,
  local: SyncData,
  remote: SyncData | null,
  options: MergeOptions,
): SyncData {
  const b = base ?? emptySyncData();
  // A missing file is a fresh start, not everything deleted.
  const r = remote ?? b;
  const isLocal = (entry: AccountEntry) => options.isLocalAccount(entry.accountId);
  const out: SyncData = {
    favorites: mergeList(b.favorites, local.favorites, r.favorites),
    channelCustomization: mergeCustomization(
      b.channelCustomization, local.channelCustomization, r.channelCustomization,
    ),
    watchlist: mergeMap(b.watchlist, local.watchlist, r.watchlist, isLocal),
    marks: mergeMap(b.marks, local.marks, r.marks, isLocal),
    resume: mergeMap(b.resume, local.resume, r.resume, isLocal),
  };
  const sources = options.includeSources
    ? mergeScalar(b.sources, local.sources, r.sources)
    : r.sources;
  if (sources) out.sources = sources;
  return out;
}

// ---------------------------------------------------------------------------
// Parsing. The file is shared, so every field is checked before it reaches
// storage; anything malformed is dropped rather than trusted.

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item !== '') : [];
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && isFinite(value);
}

function optionalString(target: Json, source: Json, key: string): void {
  if (typeof source[key] === 'string') target[key] = source[key];
}

function entryBase(value: unknown, kinds: readonly string[]): Json | null {
  if (!isObject(value)) return null;
  if (typeof value.accountId !== 'string' || typeof value.itemId !== 'string') return null;
  if (typeof value.kind !== 'string' || kinds.indexOf(value.kind) < 0) return null;
  return { accountId: value.accountId, kind: value.kind, itemId: value.itemId };
}

function parseWatchlist(value: unknown): WatchlistEntry | null {
  const entry = entryBase(value, ['vod', 'series']);
  if (!entry || !isObject(value) || !finite(value.addedAt)) return null;
  for (const key of ['name', 'poster', 'rating', 'categoryId']) {
    entry[key] = typeof value[key] === 'string' ? value[key] : '';
  }
  optionalString(entry, value, 'containerExtension');
  entry.addedAt = value.addedAt;
  return entry as unknown as WatchlistEntry;
}

function parseMark(value: unknown): CatalogMark | null {
  const entry = entryBase(value, ['vod', 'series', 'episode']);
  if (!entry || !isObject(value) || !finite(value.updatedAt)) return null;
  if (value.watched === true) entry.watched = true;
  if (value.hidden === true) entry.hidden = true;
  if (!entry.watched && !entry.hidden) return null;
  entry.updatedAt = value.updatedAt;
  return entry as unknown as CatalogMark;
}

function parseResume(value: unknown): ResumeEntry | null {
  const entry = entryBase(value, ['vod', 'episode']);
  if (!entry || !isObject(value)) return null;
  if (!finite(value.position) || !finite(value.duration) || !finite(value.updatedAt)) return null;
  for (const key of ['name', 'poster', 'ext']) {
    entry[key] = typeof value[key] === 'string' ? value[key] : '';
  }
  entry.position = value.position;
  entry.duration = value.duration;
  entry.updatedAt = value.updatedAt;
  for (const key of ['imdbId', 'tmdbId', 'categoryId']) optionalString(entry, value, key);
  if (finite(value.season)) entry.season = value.season;
  if (finite(value.episode)) entry.episode = value.episode;
  // Queues and owners are opaque catalog snapshots the player rebuilds from.
  if (Array.isArray(value.episodeQueue)) entry.episodeQueue = value.episodeQueue;
  if (isObject(value.watchlistOwner)) entry.watchlistOwner = value.watchlistOwner;
  return entry as unknown as ResumeEntry;
}

function parseEntries<T extends AccountEntry>(value: unknown, parse: (item: unknown) => T | null): Record<string, T> {
  const out: Record<string, T> = {};
  if (!isObject(value)) return out;
  for (const key of Object.keys(value)) {
    const entry = parse(value[key]);
    if (entry) out[`${entry.accountId}|${entry.kind}|${entry.itemId}`] = entry;
  }
  return out;
}

function parseOverrides<T>(value: unknown, fields: Record<string, 'string' | 'boolean' | 'number'>): Record<string, T> {
  const out: Record<string, T> = {};
  if (!isObject(value)) return out;
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (!isObject(item)) continue;
    const clean: Json = {};
    for (const field of Object.keys(fields)) {
      const type = fields[field];
      if (typeof item[field] === type && (type !== 'number' || finite(item[field]))) clean[field] = item[field];
    }
    out[key] = clean as T;
  }
  return out;
}

function parseCustomization(value: unknown): ChannelCustomization | null {
  if (!isObject(value) || value.version !== CONFIG.CHANNEL_CUSTOMIZATION_VERSION) return null;
  const out: ChannelCustomization = {
    version: CONFIG.CHANNEL_CUSTOMIZATION_VERSION,
    overrides: parseOverrides<ChannelOverride>(value.overrides, {
      name: 'string', group: 'string', epgChannelId: 'string',
      epgOffsetDeltaMinutes: 'number', hidden: 'boolean',
    }),
    groupOverrides: parseOverrides<GroupOverride>(value.groupOverrides, { name: 'string', hidden: 'boolean' }),
    order: strings(value.order),
    groupOrder: strings(value.groupOrder),
    customGroups: strings(value.customGroups),
  };
  const tidy = strings(value.tidyDismissed);
  if (tidy.length) out.tidyDismissed = tidy;
  return isEmptyCustomization(out) ? null : out;
}

function parsePlaylist(value: unknown): PlaylistEntry | null {
  if (!isObject(value)) return null;
  const { id, name, url } = value;
  if (typeof id !== 'string' || !id || typeof name !== 'string' || typeof url !== 'string' || !url) return null;
  const entry: PlaylistEntry = { id, name, url, source: 'url' };
  if (value.enabled === false) entry.enabled = false;
  if (value.source === 'xtream') {
    const xtream = value.xtream;
    if (!isObject(xtream) || typeof xtream.username !== 'string' || typeof xtream.password !== 'string') return null;
    entry.source = 'xtream';
    entry.xtream = {
      username: xtream.username,
      password: xtream.password,
      liveOutput: normalizeXtreamLiveOutputPreference(xtream.liveOutput),
    };
    const categories = normalizeLiveCategoryFilter(xtream.liveCategories);
    if (categories) entry.xtream.liveCategories = categories;
  } else if (value.source !== undefined && value.source !== 'url') {
    return null;
  }
  return entry;
}

function parseSources(value: unknown): SyncSources | undefined {
  if (!isObject(value) || !Array.isArray(value.playlists)) return undefined;
  const playlists: PlaylistEntry[] = [];
  for (const item of value.playlists) {
    const entry = parsePlaylist(item);
    if (entry && !playlists.some(pl => pl.id === entry.id)) playlists.push(entry);
  }
  const manualEpgSources: ManualEpgSource[] = [];
  if (Array.isArray(value.manualEpgSources)) {
    for (const item of value.manualEpgSources) {
      if (!isObject(item) || typeof item.url !== 'string' || !item.url) continue;
      manualEpgSources.push({ url: item.url, playlistIds: strings(item.playlistIds) });
    }
  }
  return { playlists, manualEpgSources };
}

/** Null when the text is not a sync file this version can read. */
export function parseSyncDocument(text: string): SyncData | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(raw) || raw.format !== SYNC_FORMAT || raw.version !== SYNC_VERSION) return null;
  const data = raw.data;
  if (!isObject(data)) return null;
  const out: SyncData = {
    favorites: Array.from(new Set(strings(data.favorites))),
    channelCustomization: parseCustomization(data.channelCustomization),
    watchlist: parseEntries(data.watchlist, parseWatchlist),
    marks: parseEntries(data.marks, parseMark),
    resume: parseEntries(data.resume, parseResume),
  };
  const sources = parseSources(data.sources);
  if (sources) out.sources = sources;
  return out;
}

export function serializeSyncDocument(data: SyncData, now: number): string {
  const doc: SyncDocument = { format: SYNC_FORMAT, version: SYNC_VERSION, updatedAt: now, data };
  return JSON.stringify(doc, null, 1);
}

/** The sources a TV shares: uploads are files on that TV alone. */
export function shareableSources(playlists: PlaylistEntry[], manualEpgSources: ManualEpgSource[]): SyncSources {
  const shared = playlists.filter(pl => pl.source !== 'upload').map((pl) => {
    const entry: PlaylistEntry = { id: pl.id, name: pl.name, url: pl.url, source: pl.source === 'xtream' ? 'xtream' : 'url' };
    if (pl.enabled === false) entry.enabled = false;
    if (pl.xtream) {
      entry.xtream = {
        username: pl.xtream.username,
        password: pl.xtream.password,
        liveOutput: normalizeXtreamLiveOutputPreference(pl.xtream.liveOutput),
      };
      const categories = normalizeLiveCategoryFilter(pl.xtream.liveCategories);
      if (categories) entry.xtream.liveCategories = categories;
    }
    return entry;
  });
  const ids = new Set(shared.map(pl => pl.id));
  return {
    playlists: shared,
    // A guide tied only to uploads has nothing to attach to on another TV.
    manualEpgSources: manualEpgSources
      .map(source => ({ url: source.url, playlistIds: source.playlistIds.filter(id => ids.has(id)) }))
      .filter((source, index) => !manualEpgSources[index].playlistIds.length || source.playlistIds.length),
  };
}
