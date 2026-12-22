import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import semver from "semver";
import type { AppUpdater, UpdateInfo } from "electron-updater";
import { publisherMatches, restrictDownloads, verifyArtifact } from "./artifact.js";
import type { SignedRelease, SignedUpdateConfig, SignedUpdatePorts } from "./contract.js";
import { readConfiguration, requireUpdate, verifiedRelease } from "./manifest.js";

type Staged = { release: SignedRelease; path: string; generation: string };

export function updateReason(error: unknown): string {
  if (
    error instanceof Error &&
    /^(unpublished|invalid-metadata|invalid-signature|invalid-cache|invalid-publisher|incompatible-system|download-stalled|read-only|insufficient-space|target-changed|busy|quitting)$/.test(
      error.message,
    )
  )
    return error.message;
  return "source-unavailable";
}

/** Electron net does not always supply a Node socket for the upstream timeout hook. */
export function watchDownload(onStalled: () => void) {
  let last = 0;
  const timer = setTimeout(onStalled, 120000);
  timer.unref();
  return {
    progress(bytes: number) {
      if (bytes > last) {
        last = bytes;
        timer.refresh();
      }
    },
    stop() {
      clearTimeout(timer);
    },
  };
}

export async function packagedUpdates(
  appRoot: string,
  resources: string,
  ports: SignedUpdatePorts,
) {
  const metadata = JSON.parse(await readFile(join(appRoot, "package.json"), "utf8"));
  const config = readConfiguration(metadata.applicationUpdate, ports.platform);
  const settings = parse(await readFile(join(resources, "app-update.yml"), "utf8"));
  const cacheName = config.product + "-stable-" + ports.platform + "-updater";
  requireUpdate(settings?.updaterCacheDirName === cacheName);
  if (ports.platform === "windows-x86_64")
    requireUpdate(settings.publisherName === config.publisherName);
  return new SignedUpdates(config, {
    ...ports,
    cacheDirectory: join(ports.cacheDirectory, cacheName),
  });
}

export class SignedUpdates {
  private current?: SignedRelease;
  private staged?: Staged;
  private readonly identities = new Map<string, string>();
  private suppressed?: string;
  private readonly receipt: string;
  private retryAt = 0;
  private failures = 0;
  private readonly operation = randomUUID();
  private startedAt = performance.now();

  constructor(
    private readonly config: SignedUpdateConfig,
    private readonly ports: SignedUpdatePorts,
  ) {
    this.receipt = join(ports.stateDirectory, "signed-update-handoff.json");
  }

  get origin() {
    return this.config.origin;
  }
  get generation() {
    return this.staged?.generation;
  }
  get size() {
    return this.current?.files[0].size;
  }

  attach(updater: AppUpdater) {
    restrictDownloads(updater, this.config, () => this.current?.files[0]);
    const publisher = this.config.publisherName;
    if (publisher && "verifyUpdateCodeSignature" in updater) {
      updater.verifyUpdateCodeSignature = async (_publishers: string[], path: string) =>
        (await publisherMatches(path, publisher)) ? null : "invalid-publisher";
    }
  }

  async latest(): Promise<UpdateInfo> {
    this.startedAt = performance.now();
    const result = await verifiedRelease(this.config, this.ports);
    const { version, releaseDate, minimumSystemVersion, files } = result;
    const previous = this.identities.get(version);
    requireUpdate(!previous || previous === files[0].sha256, "target-changed");
    this.identities.set(version, files[0].sha256);
    if (this.current?.version !== version) {
      this.staged = undefined;
      this.failures = 0;
      this.retryAt = 0;
    }
    this.current = result;
    this.log("verified", version);
    return {
      version,
      releaseDate,
      minimumSystemVersion,
      files,
      path: files[0].url,
      sha512: files[0].sha512,
    };
  }

  private log(outcome: string, version: string) {
    this.ports.log("desktop.update", {
      outcome,
      version,
      platform: this.ports.platform,
      operation: this.operation,
      durationMs: Math.round(performance.now() - this.startedAt),
    });
  }

  invalidate() {
    this.current = undefined;
    this.staged = undefined;
  }

  reportFailure(reason: string) {
    this.log(reason, this.current?.version ?? this.ports.currentVersion);
  }

  cancel(version: string) {
    this.suppressed = version;
    this.log("cancelled", version);
  }

  backoff(version: string) {
    this.retryAt = Date.now() + Math.min(3600000, 120000 * 2 ** Math.min(5, this.failures++));
    this.log("download-failed", version);
  }

  mayDownload(version: string) {
    return (
      this.current?.version === version && this.suppressed !== version && Date.now() >= this.retryAt
    );
  }

  async stage(version: string, path: unknown, active: () => boolean) {
    const release = this.current;
    requireUpdate(
      release &&
        version === release.version &&
        typeof path === "string" &&
        semver.gt(version, this.ports.currentVersion),
      "target-changed",
    );
    await verifyArtifact(this.ports, this.config, release.files[0], path);
    requireUpdate(this.current === release && active(), "target-changed");
    this.staged = { release, path, generation: randomUUID() };
    this.log("staged", version);
  }

  async prepare(generation: unknown) {
    this.startedAt = performance.now();
    const target = this.staged;
    requireUpdate(target && target.generation === generation, "target-changed");
    const { release, path } = target;
    const file = release.files[0];
    const assertUnchanged = await verifyArtifact(this.ports, this.config, file, path);
    const check = await verifiedRelease(this.config, this.ports);
    requireUpdate(
      check.version === release.version &&
        check.files[0].sha256 === file.sha256 &&
        check.files[0].sha512 === file.sha512 &&
        check.files[0].size === file.size,
      "target-changed",
    );
    requireUpdate(!this.ports.isQuitting(), "quitting");
    const releaseReservation = await this.ports.reserve().catch(() => {
      throw new Error("busy");
    });
    const tmp = this.receipt + "." + randomUUID();
    let saved = false;
    try {
      const handoff = JSON.stringify({
        operation: this.operation,
        from: this.ports.currentVersion,
        version: release.version,
        digest: file.sha256,
        phase: "handoff",
      });
      await writeFile(tmp, handoff, { flag: "wx", mode: 0o600, flush: true });
      await rename(tmp, this.receipt);
      saved = true;
      // Network and reservation checks must not leave a window for a swapped cache file.
      await assertUnchanged();
      if (this.staged !== target || this.ports.isQuitting() || !releaseReservation.stillReady()) {
        throw new Error("busy");
      }
      this.log("handoff", release.version);
      return releaseReservation;
    } catch (error) {
      releaseReservation();
      await unlink(saved ? this.receipt : tmp).catch((e) => {
        if (e?.code !== "ENOENT") this.log("receipt-unavailable", release.version);
      });
      throw error;
    }
  }

  async restore() {
    try {
      const state = JSON.parse(await readFile(this.receipt, "utf8"));
      if (
        state?.phase === "handoff" &&
        typeof state.version === "string" &&
        semver.valid(state.version)
      ) {
        this.suppressed = state.version;
        return { version: state.version, operation: state.operation };
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
        this.log("receipt-unavailable", this.ports.currentVersion);
    }
    return undefined;
  }

  async confirmStartup() {
    const pending = await this.restore();
    if (!pending) return;
    const success = this.ports.currentVersion === pending.version;
    this.ports.log("desktop.update", {
      outcome: success ? "started" : "not-installed",
      version: pending.version,
      operation:
        typeof pending.operation === "string" && /^[a-f0-9-]{36}$/.test(pending.operation)
          ? pending.operation
          : this.operation,
    });
    await unlink(this.receipt);
    return { success, version: pending.version };
  }
}
