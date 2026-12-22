import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, open, realpath, statfs, unlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { AppUpdater } from "electron-updater";
import type { SignedUpdateConfig, SignedUpdatePorts, UpdateArtifact } from "./contract.js";
import { requireUpdate } from "./manifest.js";

// Do not interpolate a path, publisher or any remote value into the script.
export async function publisherMatches(file: string, publisher: string): Promise<boolean> {
  const root = process.env.SystemRoot;
  if (!root) return false;
  try {
    await promisify(execFile)(
      join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$ErrorActionPreference='Stop'; $s=Get-AuthenticodeSignature -LiteralPath $env:UPDATE_PATH; if ($s.Status -ne 'Valid' -or !$s.TimeStamperCertificate -or $s.SignerCertificate.Subject -cne $env:UPDATE_DN) {exit 1}; exit 0",
      ],
      {
        windowsHide: true,
        timeout: 20000,
        env: { SystemRoot: root, WINDIR: root, UPDATE_PATH: file, UPDATE_DN: publisher },
      },
    );
    return true;
  } catch {
    return false;
  }
}

export function restrictDownloads(
  updater: AppUpdater,
  config: SignedUpdateConfig,
  target: () => UpdateArtifact | undefined,
) {
  updater.allowDowngrade = false;
  updater.allowPrerelease = false;
  updater.disableDifferentialDownload = true;
  updater.disableWebInstaller = true;
  // Only electron-updater's dedicated partition, never the renderer's default session.
  const requests = updater.netSession.webRequest;
  requests.onBeforeRequest((request, done) => {
    const file = target();
    done({ cancel: !file || request.method !== "GET" || request.url !== config.origin + file.url });
  });
  requests.onBeforeSendHeaders((request, done) => {
    for (const name of Object.keys(request.requestHeaders)) {
      if (/^(cookie|authorization|x-device-mid|x-user-staging-id)$/i.test(name))
        delete request.requestHeaders[name];
    }
    done({ requestHeaders: request.requestHeaders });
  });
  requests.onHeadersReceived((response, done) => {
    const length = Object.entries(response.responseHeaders ?? {}).find(
      ([name]) => name.toLowerCase() === "content-length",
    )?.[1];
    done({
      cancel:
        response.statusCode !== 200 ||
        !length ||
        length.length !== 1 ||
        Number(length[0]) !== target()?.size,
    });
  });
}

export async function verifyArtifact(
  ports: SignedUpdatePorts,
  config: SignedUpdateConfig,
  file: UpdateArtifact,
  path: unknown,
) {
  const expected = join(ports.cacheDirectory, "pending", basename(file.url));
  requireUpdate(typeof path === "string" && resolve(path) === expected, "invalid-cache");
  const stat = await lstat(expected).catch(() => {
    throw new Error("invalid-cache");
  });
  requireUpdate(
    stat.isFile() && !stat.isSymbolicLink() && (await realpath(path)) === expected,
    "invalid-cache",
  );
  const stream = await open(path, "r");
  const original = await stream.stat({ bigint: true }).catch(async () => {
    await stream.close();
    throw new Error("invalid-cache");
  });
  const assertUnchanged = async () => {
    const now = await lstat(expected, { bigint: true }).catch(() => {
      throw new Error("invalid-cache");
    });
    requireUpdate(
      now.isFile() &&
        now.dev === original.dev &&
        now.ino === original.ino &&
        now.size === original.size &&
        now.ctimeNs === original.ctimeNs &&
        now.mtimeNs === original.mtimeNs &&
        (await realpath(expected)) === expected,
      "invalid-cache",
    );
  };
  const sha256 = createHash("sha256");
  const sha512 = createHash("sha512");
  try {
    if (original.size === BigInt(file.size)) {
      for await (const chunk of stream.createReadStream({ autoClose: false })) {
        sha256.update(chunk);
        sha512.update(chunk);
      }
    }
  } finally {
    await stream.close();
  }
  await assertUnchanged();
  if (
    original.size !== BigInt(file.size) ||
    sha256.digest("hex") !== file.sha256 ||
    sha512.digest("base64") !== file.sha512
  ) {
    await unlink(expected);
    throw new Error("invalid-cache");
  }
  if (ports.platform === "windows-x86_64") {
    requireUpdate(
      config.publisherName && (await publisherMatches(path, config.publisherName)),
      "invalid-publisher",
    );
  }
  if (ports.platform.startsWith("darwin-")) {
    // A mounted image and a read-only Applications folder both prevent replacement.
    await Promise.all([
      access(ports.applicationDirectory, constants.W_OK),
      access(resolve(ports.applicationDirectory, "../../.."), constants.W_OK),
    ]).catch(() => {
      throw new Error("read-only");
    });
  }
  const volume = await statfs(ports.applicationDirectory);
  requireUpdate(volume.bavail * volume.bsize > file.size * 2, "insufficient-space");
  await assertUnchanged();
  return assertUnchanged;
}
