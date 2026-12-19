import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebDavTransport, resolveSyncUrl, SyncError } from './webdav-client';

type Call = { url: string; init: RequestInit };

function stubFetch(responses: Response[]): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return Promise.resolve(responses.shift() ?? new Response('', { status: 500 }));
  }));
  return calls;
}

function header(call: Call, name: string): string | undefined {
  return (call.init.headers as Record<string, string> | undefined)?.[name];
}

const URL_A = 'http://host/dav/sync/iptv-sync.json';

describe('resolveSyncUrl', () => {
  it('accepts an http(s) file and completes a folder', () => {
    expect(resolveSyncUrl(' https://host/dav/a.json ')).toBe('https://host/dav/a.json');
    expect(resolveSyncUrl('https://host/dav/')).toBe('https://host/dav/iptv-sync.json');
  });

  it('rejects anything else', () => {
    expect(resolveSyncUrl('ftp://host/a.json')).toBeNull();
    expect(resolveSyncUrl('host/a.json')).toBeNull();
    expect(resolveSyncUrl('http://host/a b.json')).toBeNull();
  });
});

describe('createWebDavTransport', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads the file with Basic auth and returns its ETag', async () => {
    const calls = stubFetch([new Response('{"a":1}', { status: 200, headers: { ETag: '"e1"' } })]);
    const result = await createWebDavTransport(URL_A, 'user', 'pässword').get(null);
    expect(result).toEqual({ status: 200, text: '{"a":1}', etag: '"e1"' });
    expect(header(calls[0], 'Authorization')).toBe(`Basic ${btoa('user:p\u00c3\u00a4ssword')}`);
    expect(header(calls[0], 'If-None-Match')).toBeUndefined();
  });

  it('reports an unchanged and a missing file', async () => {
    const calls = stubFetch([new Response(null, { status: 304 }), new Response('', { status: 404 })]);
    const transport = createWebDavTransport(URL_A, '', '');
    expect(await transport.get('"e1"')).toEqual({ status: 304 });
    expect(header(calls[0], 'If-None-Match')).toBe('"e1"');
    expect(header(calls[0], 'Authorization')).toBeUndefined();
    expect(await transport.get(null)).toEqual({ status: 404 });
  });

  it('maps a refused login to auth', async () => {
    stubFetch([new Response('', { status: 401 })]);
    await expect(createWebDavTransport(URL_A, 'u', 'p').get(null))
      .rejects.toMatchObject({ failure: 'auth', status: 401 });
  });

  it('writes with If-Match and maps 412 to a conflict', async () => {
    const calls = stubFetch([
      new Response('', { status: 201, headers: { ETag: '"e2"' } }),
      new Response('', { status: 412 }),
    ]);
    const transport = createWebDavTransport(URL_A, 'u', 'p');
    expect(await transport.put('{}', '"e1"')).toBe('"e2"');
    expect(calls[0].init.method).toBe('PUT');
    expect(header(calls[0], 'If-Match')).toBe('"e1"');
    const error = await transport.put('{}', '"e1"').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SyncError);
    expect((error as SyncError).failure).toBe('conflict');
  });

  it('never sends a weak ETag as If-Match', async () => {
    const calls = stubFetch([new Response(null, { status: 204 })]);
    expect(await createWebDavTransport(URL_A, 'u', 'p').put('{}', 'W/"e1"')).toBeNull();
    expect(header(calls[0], 'If-Match')).toBeUndefined();
  });

  it('creates missing folders when the write answers 409', async () => {
    const calls = stubFetch([
      new Response('', { status: 409 }),
      new Response('', { status: 405 }),
      new Response('', { status: 201 }),
      new Response('', { status: 201, headers: { ETag: '"e1"' } }),
    ]);
    expect(await createWebDavTransport(URL_A, 'u', 'p').put('{}', null)).toBe('"e1"');
    expect(calls.map(call => `${call.init.method ?? 'GET'} ${call.url}`)).toEqual([
      `PUT ${URL_A}`,
      'MKCOL http://host/dav/',
      'MKCOL http://host/dav/sync/',
      `PUT ${URL_A}`,
    ]);
  });
});
