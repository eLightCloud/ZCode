import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, realpath, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, it, expect, vi } from "vitest";
import { readConfiguration } from "./manifest.js";
import { exampleConfiguration } from "./contract.example.js";
import { packagedUpdates, SignedUpdates } from "./index.js";
import type { SignedUpdatePorts } from "./contract.js";

const paths: string[] = [];
afterEach(async () => {
  for (const path of paths.splice(0)) await rm(path, { recursive: true, force: true });
});

async function fixture(platform = "darwin-aarch64") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "signed-updater-")));
  paths.push(root);
  const pair = generateKeyPairSync("ed25519");
  const key = pair.publicKey
    .export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("base64");
  const config = { ...exampleConfiguration(key), publisherName: "CN=Fixture" };
  const data = randomBytes(1200);
  const sha256 = createHash("sha256").update(data).digest("hex");
  const name =
    platform === "windows-x86_64"
      ? "example-x64.exe"
      : platform === "darwin-aarch64"
        ? "example-arm64.zip"
        : "example-x64.zip";
  const file = join(root, "pending", name);
  await mkdir(join(root, "pending"));
  await mkdir(join(root, "App.app", "Contents", "MacOS"), { recursive: true });
  await writeFile(file, data);
  const item = {
    url: config.path + "/files/build-01/" + platform + "/" + sha256 + "/" + name,
    size: data.length,
    sha256,
    sha512: createHash("sha512").update(data).digest("base64"),
  };
  const manifest = {
    product: "example",
    releaseRef: "build-01",
    channel: "1",
    version: "3.16.3",
    platform,
    minimumSystemVersion: "10.0.0",
    releaseDate: "2026-11-01T00:00:00Z",
    files: [item],
  };
  const control = { response: 200, valid: true, content: "", safe: true, quitting: false };
  const release = Object.assign(vi.fn(), { stillReady: () => control.safe });
  const request = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.redirect).toBe("error");
    expect(init?.credentials).toBe("omit");
    const bytes = Buffer.from(control.content || JSON.stringify(manifest));
    if (String(url).includes("/proof/")) {
      expect(String(url)).toBe(
        config.origin + config.path + "/proof/" + createHash("sha256").update(bytes).digest("hex"),
      );
      const signature = sign(
        null,
        control.valid ? bytes : randomBytes(100),
        pair.privateKey,
      ).toString("base64");
      return Response.json({
        signatures: [
          { keyId: "next", signature },
          { keyId: "primary", signature },
        ],
      });
    }
    expect(init?.headers).toEqual({ "X-Platform": platform, "X-Release-Channel": "1" });
    expect(String(url)).toBe(
      config.origin + config.path + "/manifest?platform=" + platform + "&channel=1",
    );
    return new Response(bytes, { status: control.response });
  });
  const ports: SignedUpdatePorts = {
    platform,
    kernel: "21.0.0",
    stateDirectory: root,
    applicationDirectory: join(root, "App.app", "Contents", "MacOS"),
    cacheDirectory: root,
    currentVersion: "3.16.2",
    reserve: vi.fn(async () => release),
    request,
    isQuitting: () => control.quitting,
    log: vi.fn(),
  };
  const updater = new SignedUpdates(config, ports);
  async function ready() {
    await updater.latest();
    await updater.stage(manifest.version, file, () => true);
  }
  return { ports, updater, manifest, item, file, root, ready, config, release, control };
}

describe("packaged update contract", () => {
  it.each(["darwin-aarch64", "darwin-x86_64", "windows-x86_64"])(
    "accepts only signed bytes for %s",
    async (platform) => {
      const { updater, manifest, item } = await fixture(platform);
      const info = await updater.latest();
      expect(info.version).toBe(manifest.version);
      expect(info.files).toEqual([item]);
      expect(info).not.toHaveProperty("packages");
      expect(info).not.toHaveProperty("product");
    },
  );
  it("allows only the selected full download and removes identifying headers", async () => {
    const { updater, config, item } = await fixture();
    const hooks = {
      onBeforeRequest: vi.fn(),
      onHeadersReceived: vi.fn(),
      onBeforeSendHeaders: vi.fn(),
    };
    const target = { netSession: { webRequest: hooks } };
    updater.attach(target as unknown as Parameters<SignedUpdates["attach"]>[0]);
    expect(target).toMatchObject({
      disableWebInstaller: true,
      disableDifferentialDownload: true,
      allowPrerelease: false,
      allowDowngrade: false,
    });
    const done = vi.fn();
    const before = hooks.onBeforeRequest.mock.calls[0]![0];
    const headers = hooks.onBeforeSendHeaders.mock.calls[0]![0];
    const received = hooks.onHeadersReceived.mock.calls[0]![0];
    const request = { method: "GET", url: config.origin + item.url };
    before(request, done);
    expect(done).toHaveBeenLastCalledWith({ cancel: true });
    await updater.latest();
    before(request, done);
    expect(done).toHaveBeenLastCalledWith({ cancel: false });
    before({ ...request, url: request.url + "?other" }, done);
    expect(done).toHaveBeenLastCalledWith({ cancel: true });
    headers(
      {
        requestHeaders: {
          Cookie: "x",
          Authorization: "x",
          "X-Device-Mid": "x",
          "x-user-staging-id": "x",
          Accept: "application/octet-stream",
        },
      },
      done,
    );
    expect(done).toHaveBeenLastCalledWith({
      requestHeaders: { Accept: "application/octet-stream" },
    });
    for (const [statusCode, size, cancel] of [
      [200, item.size, false],
      [302, item.size, true],
      [206, item.size, true],
      [200, item.size + 1, true],
    ]) {
      received({ statusCode, responseHeaders: { "Content-Length": [String(size)] } }, done);
      expect(done).toHaveBeenLastCalledWith({ cancel });
    }
    updater.invalidate();
    before(request, done);
    expect(done).toHaveBeenLastCalledWith({ cancel: true });
  });

  it("binds policy to the secure origin, public key, publisher and cache", async () => {
    const { config, root, ports } = await fixture("windows-x86_64");
    for (const patch of [
      { origin: "http://foo.invalid" },
      { origin: "https://user@foo.invalid" },
      { path: "/a/../b" },
      { publicKeys: {} },
      { publisherName: null },
    ])
      expect(() => readConfiguration({ ...config, ...patch }, ports.platform)).toThrow();
    await writeFile(join(root, "package.json"), JSON.stringify({ applicationUpdate: config }));
    await writeFile(
      join(root, "app-update.yml"),
      "updaterCacheDirName: example-stable-windows-x86_64-updater",
    );
    await expect(packagedUpdates(root, root, ports)).rejects.toThrow();
    await writeFile(
      join(root, "app-update.yml"),
      "updaterCacheDirName: example-stable-windows-x86_64-updater\npublisherName: CN=Fixture",
    );
    expect(await packagedUpdates(root, root, ports)).toBeInstanceOf(SignedUpdates);
  });
  it("rejects changed bytes, missing publications, server failure and oversized bodies", async () => {
    const { updater, control } = await fixture();
    control.valid = false;
    await expect(updater.latest()).rejects.toThrow("invalid-signature");
    control.response = 404;
    await expect(updater.latest()).rejects.toThrow("unpublished");
    control.response = 503;
    await expect(updater.latest()).rejects.toThrow("source-unavailable");
    control.response = 200;
    control.content = "x".repeat(32769);
    await expect(updater.latest()).rejects.toThrow("invalid-metadata");
  });
  it("rejects alternate URLs, repeated keys, unsupported systems and different targets even with a valid signature", async () => {
    const { updater, manifest, item, control } = await fixture();
    for (const patch of [
      { channel: "3" },
      { releaseDate: "2026-02-30T12:00:00Z" },
      { platform: "other" },
      { product: "other" },
      { version: "3.16.2+build.3" },
      { minimumSystemVersion: "22.0.0" },
      { packages: {} },
      { files: [item, item] },
      { files: [{ ...item, url: "https://other.invalid" + item.url }] },
      { files: [{ ...item, size: 0 }] },
    ]) {
      control.content = JSON.stringify({ ...manifest, ...patch });
      await expect(updater.latest()).rejects.toThrow();
    }
    control.content = '{"channel":"3",' + JSON.stringify(manifest).slice(1);
    await expect(updater.latest()).rejects.toThrow();
  });
  it("never uses a stale generation, a cancelled request or a revoked package", async () => {
    const { updater, manifest, ready, control, ports, file } = await fixture();
    await ready();
    await expect(updater.prepare("stale")).rejects.toThrow("target-changed");
    await expect(updater.stage(manifest.version, file, () => false)).rejects.toThrow();
    control.response = 404;
    await expect(updater.prepare(updater.generation)).rejects.toThrow("unpublished");
    expect(ports.reserve).not.toHaveBeenCalled();
  });
  it("verifies staged bytes again and quarantines a corrupted package", async () => {
    const { updater, file, ready, ports } = await fixture();
    await ready();
    await writeFile(file, randomBytes(1200));
    await expect(updater.prepare(updater.generation)).rejects.toThrow("invalid-cache");
    expect(ports.reserve).not.toHaveBeenCalled();
    await expect(readFile(file)).rejects.toThrow();
  });
  it("refuses cache replacement while awaiting work reservations", async () => {
    const { updater, ready, ports, file, release } = await fixture();
    await ready();
    ports.reserve = async () => {
      await writeFile(file, "changed");
      return release;
    };
    await expect(updater.prepare(updater.generation)).rejects.toThrow("invalid-cache");
    expect(release).toHaveBeenCalledOnce();
    expect(await updater.restore()).toBeUndefined();
  });

  it("pauses auto download on cancellation and retries only against a new target", async () => {
    const { updater, manifest } = await fixture();
    await updater.latest();
    updater.cancel(manifest.version);
    await updater.latest();
    expect(updater.mayDownload(manifest.version)).toBe(false);
    manifest.version = "3.16.4";
    await updater.latest();
    expect(updater.mayDownload(manifest.version)).toBe(true);
    updater.backoff(manifest.version);
    expect(updater.mayDownload(manifest.version)).toBe(false);
  });
  it("releases admission if work starts before handoff and records no success", async () => {
    const { updater, ready, release, control } = await fixture();
    await ready();
    control.safe = false;
    await expect(updater.prepare(updater.generation)).rejects.toThrow("busy");
    expect(release).toHaveBeenCalledOnce();
    expect(await updater.restore()).toBeUndefined();
  });
  it("only marks success on the next healthy start of the selected version", async () => {
    const { updater, ready, config, ports, manifest } = await fixture();
    await ready();
    await updater.prepare(updater.generation);
    const next = new SignedUpdates(config, { ...ports, currentVersion: manifest.version });
    expect(await next.confirmStartup()).toEqual({ success: true, version: manifest.version });
    expect(await next.restore()).toBeUndefined();
  });
});
