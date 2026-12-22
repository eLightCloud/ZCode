# Packaged signed updates

The optional desktop-signed-update adapter owns verification of a packaged application's
stable release, exact download destination and durable local handoff. Desktop Main remains
the sole owner of menu, download and installation state. Only a trusted packaged origin and
keyring can authorize a release. Invalid or absent policy never falls back to the generic feed.

The manifest is a single compact UTF-8 JSON object (a YAML subset), without BOM or trailing
newline. Verify its raw bytes against a detached Ed25519 signature before decoding. The
proof URL uses the SHA-256 of the bytes. A target has exactly one rooted file URL, a platform,
a stable channel, version, kernel floor, date, size and both digests. Never forward arbitrary
manifest fields. Only the current file may be fetched by the dedicated updater session.

Main serializes check, staging, explicit selection and preflight. The admission is reversible
until the last generation check and durable local handoff. No polling, ordinary quit, restored
notes or renderer-provided file path can authorize installation. Verify the cache and
publisher again before handing off. An interrupted attempt suppresses automatic retry on
the same version, without becoming authoritative evidence of an installed application.
