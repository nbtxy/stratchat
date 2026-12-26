/**
 * Shared schema for multi-platform direct-download releases stored in the
 * `stratchat-releases` R2 bucket (macOS, Android, Windows, Linux).
 *
 * R2 layout:
 *   releases/latest.json                     manifest, merged on every publish
 *   releases/<platform>/<filename>           immutable versioned installers
 */

export const RELEASE_PLATFORMS = [
	"macos",
	"android",
	"windows",
	"linuxDeb",
	"linuxAppImage",
] as const;

export type ReleasePlatform = (typeof RELEASE_PLATFORMS)[number];

export interface ReleaseArtifact {
	version: string;
	filename: string;
	/** Relative download URL on the apex, e.g. `/downloads/macos/StratChat-0.1.0-universal.dmg`. */
	url: string;
	size: number;
	sha256: string;
	published_at: string;
}

export interface ReleasesManifest {
	updated_at: string;
	artifacts: Partial<Record<ReleasePlatform, ReleaseArtifact>>;
}

export const RELEASES_MANIFEST_KEY = "releases/latest.json";

/** Strict filename allowlist: no path separators, no spaces, no control chars. */
export const RELEASE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;

export function isReleasePlatform(value: string): value is ReleasePlatform {
	return (RELEASE_PLATFORMS as readonly string[]).includes(value);
}

export function releaseObjectKey(platform: ReleasePlatform, filename: string): string {
	return `releases/${platform}/${filename}`;
}

export function releaseDownloadUrl(platform: ReleasePlatform, filename: string): string {
	return `/downloads/${platform}/${encodeURIComponent(filename)}`;
}

export function releaseContentType(filename: string): string {
	const lower = filename.toLowerCase();
	if (lower.endsWith(".dmg")) return "application/x-apple-diskimage";
	if (lower.endsWith(".apk")) return "application/vnd.android.package-archive";
	if (lower.endsWith(".exe")) return "application/vnd.microsoft.portable-executable";
	if (lower.endsWith(".msi")) return "application/x-msi";
	if (lower.endsWith(".deb")) return "application/vnd.debian.binary-package";
	if (lower.endsWith(".appimage")) return "application/x-executable";
	if (lower.endsWith(".zip")) return "application/zip";
	return "application/octet-stream";
}
