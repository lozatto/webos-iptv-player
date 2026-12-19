// The setup state and actions as they travel between the TV, the bundled
// service, and the phone page. Types only.

// What GET /info tells the TV app about the service.
export interface ServiceInfo {
  ip: string;
  port: number;
  setupUrl: string;
  manualUrl: string;
  pairingCode: string;
  // Absolute upload storage path on the device, for debugging.
  dataDir?: string;
}

export interface OnlineSubtitleState {
  preferredLanguage: string;
  subdlConfigured: boolean;
  assrtConfigured: boolean;
  opensubtitlesConfigured: boolean;
  opensubtitlesApiKeyConfigured: boolean;
  opensubtitlesPasswordConfigured: boolean;
  opensubtitlesUsername: string;
}

export interface AiState {
  baseUrl: string;
  model: string;
  apiKeyConfigured: boolean;
  extraHeadersConfigured: boolean;
}

// Sync between TVs through one shared WebDAV file.
export interface SyncSetupState {
  url: string;
  username: string;
  passwordConfigured: boolean;
  includeSources: boolean;
}

export interface ManualEpgSource {
  url: string;
  // Empty means the source applies to every playlist.
  playlistIds: string[];
}

export interface SetupState {
  playlists: Array<{ id: string; name: string; url: string; enabled?: boolean }>;
  xtreamAccounts: Array<{
    id: string;
    name: string;
    serverUrl: string;
    username: string;
    enabled?: boolean;
  }>;
  uploadedPlaylists: Array<{
    id: string;
    uploadId: string;
    enabled?: boolean;
  }>;
  manualEpgSources: ManualEpgSource[];
  onlineSubtitles: OnlineSubtitleState;
  ai: AiState;
  sync: SyncSetupState;
}

export interface OpenSubtitlesCredentials {
  apiKey?: string;
  username?: string;
  password?: string;
}

export type SetupActionPayload =
  | { type: 'playlist'; name: string; url: string }
  | { type: 'xtream'; serverUrl: string; username: string; password: string }
  | { type: 'manual-epg-sources'; sources: ManualEpgSource[] }
  | { type: 'remove-source'; sourceId: string }
  | { type: 'set-source-enabled'; sourceId: string; enabled: boolean }
  | {
      type: 'online-subtitles';
      preferredLanguage: string;
      subdlApiKey?: string;
      assrtApiKey?: string;
      opensubtitles?: OpenSubtitlesCredentials | null;
    }
  | {
      type: 'ai';
      baseUrl: string;
      model: string;
      // Omitted keeps the TV's value; an empty string clears it.
      apiKey?: string;
      extraHeaders?: string;
    }
  | {
      type: 'sync';
      // Empty turns sync off.
      url: string;
      username: string;
      // Omitted keeps the TV's value; an empty string clears it.
      password?: string;
      includeSources: boolean;
    };

export type SetupAction = SetupActionPayload & { id: number };
