export interface SignedUpdateConfig {
  product: string;
  origin: string;
  path: string;
  publicKeys: Record<string, string>;
  publisherName?: string;
}

export interface UpdateArtifact {
  url: string;
  sha256: string;
  sha512: string;
  size: number;
}

export interface SignedRelease {
  product: string;
  platform: string;
  channel: "1";
  releaseRef: string;
  releaseDate: string;
  version: string;
  minimumSystemVersion: string;
  files: [UpdateArtifact];
}

export interface SignedUpdatePorts {
  platform: string;
  kernel: string;
  currentVersion: string;
  stateDirectory: string;
  cacheDirectory: string;
  applicationDirectory: string;
  reserve: () => Promise<(() => void) & { stillReady: () => boolean }>;
  isQuitting: () => boolean;
  request: typeof fetch;
  log: (event: string, fields: Record<string, string | number>) => void;
}
