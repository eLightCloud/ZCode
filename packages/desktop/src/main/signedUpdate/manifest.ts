import { createHash, createPublicKey, verify } from "node:crypto";
import semver from "semver";
import type { SignedRelease, SignedUpdateConfig, SignedUpdatePorts } from "./contract.js";

const version = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/;
const keyId = /^[a-zA-Z0-9_-]{1,64}$/;

export function requireUpdate(condition: unknown, reason = "invalid-metadata"): asserts condition {
  if (!condition) throw new Error(reason);
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasKeys(value: Record<string, unknown>, keys: string[]) {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function base64(input: unknown, length: number) {
  requireUpdate(typeof input === "string");
  const raw = Buffer.from(input, "base64");
  requireUpdate(raw.length === length && raw.toString("base64") === input);
  return raw;
}

export function readConfiguration(input: unknown, platform: string): SignedUpdateConfig {
  requireUpdate(object(input));
  const { product, origin, path, publicKeys, publisherName } = input;
  requireUpdate(typeof product === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(product));
  requireUpdate(
    typeof origin === "string" &&
      new URL(origin).origin === origin &&
      origin.startsWith("https://"),
  );
  requireUpdate(typeof path === "string" && /^(?:\/[a-zA-Z0-9_-]+)+$/.test(path));
  requireUpdate(["darwin-aarch64", "darwin-x86_64", "windows-x86_64"].includes(platform));
  if (platform === "windows-x86_64") {
    requireUpdate(typeof publisherName === "string" && publisherName.includes("CN="));
  }
  requireUpdate(
    object(publicKeys) &&
      Object.keys(publicKeys).length >= 1 &&
      Object.keys(publicKeys).length <= 8,
  );
  const keys: Record<string, string> = Object.create(null);
  for (const [id, text] of Object.entries(publicKeys)) {
    requireUpdate(keyId.test(id));
    keys[id] = base64(text, 32).toString("base64");
  }
  return {
    product,
    origin,
    path,
    publicKeys: keys,
    ...(typeof publisherName === "string" ? { publisherName } : {}),
  };
}

async function boundedGet(
  ports: SignedUpdatePorts,
  url: string,
  signal: AbortSignal,
  limit: number,
  headers?: Record<string, string>,
) {
  const response = await ports.request(url, {
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    headers,
    signal,
  });
  if (
    response.status !== 200 ||
    !response.body ||
    Number(response.headers.get("content-length")) > limit
  ) {
    await response.body?.cancel();
    throw new Error(response.status === 404 ? "unpublished" : "source-unavailable");
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      requireUpdate(length <= limit);
      chunks.push(Buffer.from(next.value));
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel();
  }
}

function checkProof(config: SignedUpdateConfig, bytes: Buffer, proof: Buffer) {
  const value: unknown = JSON.parse(proof.toString("utf8"));
  requireUpdate(
    object(value) &&
      hasKeys(value, ["signatures"]) &&
      Array.isArray(value.signatures) &&
      value.signatures.length > 0 &&
      value.signatures.length <= 8,
  );
  const seen = new Set<string>();
  let matches = false;
  for (const item of value.signatures as unknown[]) {
    requireUpdate(
      object(item) &&
        hasKeys(item, ["keyId", "signature"]) &&
        typeof item.keyId === "string" &&
        keyId.test(item.keyId) &&
        !seen.has(item.keyId),
    );
    seen.add(item.keyId);
    const signature = base64(item.signature, 64);
    if (!Object.hasOwn(config.publicKeys, item.keyId)) continue;
    // RFC 8410 SubjectPublicKeyInfo for a raw Ed25519 key.
    const key = createPublicKey({
      format: "der",
      type: "spki",
      key: Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        base64(config.publicKeys[item.keyId], 32),
      ]),
    });
    matches ||= verify(null, bytes, key, signature);
  }
  requireUpdate(matches, "invalid-signature");
}

export async function verifiedRelease(
  config: SignedUpdateConfig,
  ports: SignedUpdatePorts,
): Promise<SignedRelease> {
  const signal = AbortSignal.timeout(5000);
  const base = config.origin + config.path;
  const bytes = await boundedGet(
    ports,
    base + "/manifest?platform=" + ports.platform + "&channel=1",
    signal,
    32768,
    { "X-Platform": ports.platform, "X-Release-Channel": "1" },
  );
  const digest = createHash("sha256").update(bytes).digest("hex");
  const proof = await boundedGet(ports, base + "/proof/" + digest, signal, 8192);
  checkProof(config, bytes, proof);
  const data: unknown = JSON.parse(bytes.toString("utf8"));
  // Only the compact signed representation is legal, including unique keys.
  requireUpdate(
    object(data) &&
      bytes.equals(Buffer.from(JSON.stringify(data))) &&
      hasKeys(data, [
        "product",
        "releaseRef",
        "platform",
        "channel",
        "version",
        "minimumSystemVersion",
        "releaseDate",
        "files",
      ]),
  );
  const {
    product,
    platform,
    channel,
    version: tag,
    minimumSystemVersion,
    releaseRef,
    releaseDate,
    files,
  } = data;
  requireUpdate(product === config.product && platform === ports.platform && channel === "1");
  requireUpdate(typeof tag === "string" && version.test(tag));
  requireUpdate(typeof minimumSystemVersion === "string" && version.test(minimumSystemVersion));
  const kernel = semver.coerce(ports.kernel);
  requireUpdate(kernel && semver.gte(kernel, minimumSystemVersion), "incompatible-system");
  requireUpdate(
    typeof releaseRef === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(releaseRef),
  );
  requireUpdate(
    typeof releaseDate === "string" &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(releaseDate) &&
      Number.isFinite(Date.parse(releaseDate)) &&
      new Date(releaseDate).toISOString().slice(0, 19) === releaseDate.slice(0, 19),
  );
  requireUpdate(
    Array.isArray(files) &&
      files.length === 1 &&
      object(files[0]) &&
      hasKeys(files[0], ["url", "size", "sha256", "sha512"]),
  );
  const { url, size, sha256, sha512 } = files[0];
  requireUpdate(
    typeof size === "number" && Number.isSafeInteger(size) && size > 0 && size <= 2 ** 31,
  );
  requireUpdate(typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256));
  requireUpdate(typeof sha512 === "string" && base64(sha512, 64).length === 64);
  requireUpdate(typeof url === "string");
  const name = url.slice(url.lastIndexOf("/") + 1);
  requireUpdate(
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}\.(zip|exe)$/.test(name) &&
      name.endsWith(platform === "windows-x86_64" ? ".exe" : ".zip") &&
      name.includes("arm64") === (platform === "darwin-aarch64") &&
      (platform !== "darwin-x86_64" || !url.includes("arm64")) &&
      url === [config.path, "files", releaseRef, platform, sha256, name].join("/"),
  );
  return {
    product,
    platform,
    channel,
    version: tag,
    minimumSystemVersion,
    releaseDate,
    releaseRef,
    files: [{ url, size, sha256, sha512 }],
  };
}
