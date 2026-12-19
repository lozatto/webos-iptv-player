import { describe, expect, it } from 'vitest';
import { CONFIG } from '../../config';
import type { CatalogMark, PlaylistEntry, ResumeEntry } from '../../types';
import {
  accountMap,
  emptySyncData,
  mergeCustomization,
  mergeList,
  mergeMap,
  mergeSyncData,
  parseSyncDocument,
  sameValue,
  serializeSyncDocument,
  shareableSources,
  toLocalMap,
  toPortableMap,
  type SyncData,
} from './sync-data';

const options = { includeSources: false, isLocalAccount: () => true };

function mark(accountId: string, itemId: string, updatedAt: number): CatalogMark {
  return { accountId, kind: 'vod', itemId, watched: true, updatedAt };
}

function resume(accountId: string, itemId: string, position: number, updatedAt: number): ResumeEntry {
  return { accountId, kind: 'vod', itemId, name: 'Alpha', poster: '', ext: 'mp4', position, duration: 6000, updatedAt };
}

function customization(order: string[], hidden: string[] = []): SyncData['channelCustomization'] {
  const overrides: Record<string, { hidden: boolean }> = {};
  for (const key of hidden) overrides[key] = { hidden: true };
  return {
    version: CONFIG.CHANNEL_CUSTOMIZATION_VERSION,
    overrides,
    order,
    groupOrder: [],
    groupOverrides: {},
    customGroups: [],
  };
}

describe('mergeList', () => {
  it('keeps both TVs additions', () => {
    expect(mergeList(['ch1'], ['ch1', 'ch2'], ['ch1', 'ch3'])).toEqual(['ch1', 'ch3', 'ch2']);
  });

  it('drops an item this TV removed', () => {
    expect(mergeList(['ch1', 'ch2'], ['ch2'], ['ch1', 'ch2'])).toEqual(['ch2']);
  });

  it('drops an item the other TV removed', () => {
    expect(mergeList(['ch1', 'ch2'], ['ch1', 'ch2'], ['ch2'])).toEqual(['ch2']);
  });

  it('unions both lists without a base', () => {
    expect(mergeList([], ['ch1', 'ch2'], ['ch2', 'ch3'])).toEqual(['ch2', 'ch3', 'ch1']);
  });
});

describe('mergeMap', () => {
  it('takes the side that changed', () => {
    const base = { a: 1, b: 2 };
    expect(mergeMap(base, { a: 5, b: 2 }, { a: 1, b: 7 })).toEqual({ a: 5, b: 7 });
  });

  it('removes a key one side deleted', () => {
    expect(mergeMap({ a: 1, b: 2 }, { a: 1 }, { a: 1, b: 2 })).toEqual({ a: 1 });
  });

  it('keeps the newer entry when both changed', () => {
    const base = { x: mark('l1', '1', 1) };
    const local = { x: { ...mark('l1', '1', 5), hidden: true } };
    const remote = { x: mark('l1', '1', 9) };
    expect(mergeMap(base, local, remote).x.updatedAt).toBe(9);
    expect(mergeMap(base, remote, local).x.updatedAt).toBe(9);
  });

  it('keeps an edit over a deletion', () => {
    expect(mergeMap({ x: resume('l1', '1', 100, 1) }, {}, { x: resume('l1', '1', 900, 2) }).x.position).toBe(900);
  });

  it('keeps entries of accounts this TV lacks', () => {
    const entry = resume('xtream:http://host/b|user', '1', 100, 1);
    const merged = mergeMap({ k: entry }, {}, { k: entry }, value => !value.accountId.includes('/b'));
    expect(merged).toEqual({ k: entry });
  });
});

describe('mergeCustomization', () => {
  it('merges hidden channels from both TVs', () => {
    const merged = mergeCustomization(null, customization([], ['ch1']), customization([], ['ch2']));
    expect(Object.keys(merged!.overrides).sort()).toEqual(['ch1', 'ch2']);
  });

  it('becomes null when a reset empties it', () => {
    const base = customization(['ch1', 'ch2']);
    expect(mergeCustomization(base, null, base)).toBeNull();
  });

  it('lets the file win an order both TVs changed', () => {
    const merged = mergeCustomization(customization(['ch1']), customization(['ch2']), customization(['ch3']));
    expect(merged!.order).toEqual(['ch3']);
  });
});

describe('accounts', () => {
  const tvA: PlaylistEntry[] = [{ id: 'plA', name: 'A', url: 'http://host/', source: 'xtream', xtream: { username: 'user', password: 'pw' } }];
  const tvB: PlaylistEntry[] = [{ id: 'plB', name: 'B', url: 'http://host', source: 'xtream', xtream: { username: 'user', password: 'pw' } }];

  it('maps one Xtream login to the same portable account on every TV', () => {
    const portable = toPortableMap({ 'plA|vod|1': resume('plA', '1', 100, 1) }, accountMap(tvA));
    const local = toLocalMap(portable, accountMap(tvB));
    expect(Object.keys(local)).toEqual(['plB|vod|1']);
    expect(local['plB|vod|1'].accountId).toBe('plB');
  });

  it('skips entries of an account the TV lacks', () => {
    const portable = toPortableMap({ 'plA|vod|1': resume('plA', '1', 100, 1) }, accountMap(tvA));
    expect(toLocalMap(portable, accountMap([]))).toEqual({});
  });
});

describe('mergeSyncData', () => {
  it('treats a missing file as unchanged, not emptied', () => {
    const base: SyncData = { ...emptySyncData(), favorites: ['ch1'] };
    const local: SyncData = { ...emptySyncData(), favorites: ['ch1', 'ch2'] };
    expect(mergeSyncData(base, local, null, options).favorites).toEqual(['ch1', 'ch2']);
  });

  it('keeps the file sources when this TV does not share its own', () => {
    const sources = { playlists: [{ id: 'p1', name: 'Alpha', url: 'http://host/a', source: 'url' as const }], manualEpgSources: [] };
    const remote: SyncData = { ...emptySyncData(), sources };
    const merged = mergeSyncData(null, emptySyncData(), remote, options);
    expect(merged.sources).toEqual(sources);
  });

  it('adopts the file sources on a first sync that shares them', () => {
    const remoteSources = { playlists: [{ id: 'p1', name: 'Alpha', url: 'http://host/a', source: 'url' as const }], manualEpgSources: [] };
    const localSources = { playlists: [{ id: 'p2', name: 'Bravo', url: 'http://host/b', source: 'url' as const }], manualEpgSources: [] };
    const merged = mergeSyncData(
      null,
      { ...emptySyncData(), sources: localSources },
      { ...emptySyncData(), sources: remoteSources },
      { ...options, includeSources: true },
    );
    expect(merged.sources).toEqual(remoteSources);
  });
});

describe('parseSyncDocument', () => {
  it('round-trips a serialized document', () => {
    const data: SyncData = {
      favorites: ['ch1'],
      channelCustomization: customization(['ch1'], ['ch2']),
      watchlist: { 'a|vod|1': { accountId: 'a', kind: 'vod', itemId: '1', name: 'Alpha', poster: '', rating: '', categoryId: 'c1', addedAt: 3 } },
      marks: { 'a|vod|1': mark('a', '1', 4) },
      resume: { 'a|vod|1': resume('a', '1', 100, 5) },
      sources: { playlists: [{ id: 'p1', name: 'Alpha', url: 'http://host/a', source: 'url' }], manualEpgSources: [{ url: 'http://host/e', playlistIds: ['p1'] }] },
    };
    expect(sameValue(parseSyncDocument(serializeSyncDocument(data, 1)), data)).toBe(true);
  });

  it('rejects a file of another format', () => {
    expect(parseSyncDocument('{"data":{}}')).toBeNull();
    expect(parseSyncDocument('not json')).toBeNull();
  });

  it('drops malformed entries', () => {
    const text = JSON.stringify({
      format: 'webos-iptv-sync',
      version: 1,
      updatedAt: 1,
      data: {
        favorites: ['ch1', 3, null],
        marks: { bad: { accountId: 'a', kind: 'x', itemId: '1', updatedAt: 1, watched: true } },
        resume: { bad: { accountId: 'a', kind: 'vod', itemId: '1', position: 'x' } },
        channelCustomization: { version: 999 },
        sources: { playlists: [{ id: 'p1', name: 'Alpha', url: 'http://host/a', source: 'upload' }] },
      },
    });
    const data = parseSyncDocument(text)!;
    expect(data.favorites).toEqual(['ch1']);
    expect(data.marks).toEqual({});
    expect(data.resume).toEqual({});
    expect(data.channelCustomization).toBeNull();
    expect(data.sources!.playlists).toEqual([]);
  });
});

describe('shareableSources', () => {
  it('leaves out uploads and guides tied only to them', () => {
    const shared = shareableSources([
      { id: 'p1', name: 'Alpha', url: 'http://host/a', source: 'url' },
      { id: 'u1', name: 'Bravo', url: 'http://host/u', source: 'upload', count: 3 },
    ], [
      { url: 'http://host/e1', playlistIds: ['u1'] },
      { url: 'http://host/e2', playlistIds: [] },
      { url: 'http://host/e3', playlistIds: ['p1', 'u1'] },
    ]);
    expect(shared.playlists.map(pl => pl.id)).toEqual(['p1']);
    expect(shared.manualEpgSources).toEqual([
      { url: 'http://host/e2', playlistIds: [] },
      { url: 'http://host/e3', playlistIds: ['p1'] },
    ]);
  });
});
