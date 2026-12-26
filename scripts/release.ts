/**
 * Unified multi-platform release publisher for StratChat (all direct-download
 * platforms: macOS, Android, Windows, Linux; iOS ships via App Store).
 *
 * Uploads immutable versioned binaries to the `stratchat-releases` R2 bucket and
 * atomically merges `releases/latest.json`, which the Worker serves at:
 *   GET https://stratchat.app/api/v1/releases
 *   GET https://stratchat.app/downloads/<platform>/<filename>
 *   GET https://stratchat.app/downloads/<platform>/latest
 *
 * Usage:
 *   npm run release                              # auto-discover & upload all local builds
 *   npm run release -- --dry-run                 # preview what would be uploaded
 *   npm run release -- --mac                     # upload only macOS
 *   npm run release -- --mac --build             # build macOS release.sh first, then upload
 *   npm run release -- --local                   # target local dev R2 instead of production
 *   npm run release -- --force                   # allow overwriting same filename/version
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	RELEASE_FILENAME_RE,
	releaseContentType,
	releaseDownloadUrl,
	releaseObjectKey,
	RELEASES_MANIFEST_KEY,
	type ReleaseArtifact,
	type ReleasePlatform,
	type ReleasesManifest,
} from "../src/shared/releases.ts";

const BUCKET = "stratchat-releases";
const SITE_ORIGIN = "https://stratchat.app";
const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = resolve(HERE, "..");
const WORKSPACE_ROOT = resolve(WORKER_ROOT, "..");

const CLIENT_ROOT = resolve(WORKSPACE_ROOT, "stratchat_client");
const MAC_REPO = resolve(CLIENT_ROOT, "stratchat_apple/stratchat_mac");
const ANDROID_REPO = resolve(CLIENT_ROOT, "stratchat_android");
const WIN_REPO = resolve(CLIENT_ROOT, "stratchat_win_linux");
const ROOT_RELEASE_DIR = resolve(WORKSPACE_ROOT, "release");

interface Candidate {
	platform: ReleasePlatform;
	filePath: string;
	filename: string;
	version: string;
}

interface ParsedArgs {
	local: boolean;
	force: boolean;
	dryRun: boolean;
	build: boolean;
	help: boolean;
	versionOverride: string | null;
	selected: Set<ReleasePlatform>;
	overrides: Partial<Record<ReleasePlatform, string>>;
}

function printHelp(): void {
	console.log(`
StratChat Multi-Platform Release Publisher (macOS · Android · Windows · Linux)

Usage:
  npm run release [options]

Platform selection (omit all to auto-discover every local build found):
  --mac [path]               Publish macOS Universal .dmg
  --android [path]           Publish Android release .apk
  --win [path]               Publish Windows installer (.exe / .msi)
  --linux                    Auto-discover Linux .deb and .AppImage
  --linux-deb [path]         Publish Linux .deb package
  --linux-appimage [path]    Publish Linux .AppImage package

Options:
  --build                    Run local build script before uploading
  --version <ver>            Override version string for explicit file paths
  --dry-run                  Print discovered artifacts & target URLs without uploading
  --local                    Upload to local wrangler R2 instead of production (--remote)
  --force                    Overwrite an existing file with the same filename
  -h, --help                 Show this help
`);
}

function die(message: string): never {
	console.error(`\x1b[31merror:\x1b[0m ${message}`);
	process.exit(1);
}

function warn(message: string): void {
	console.warn(`\x1b[33mwarn:\x1b[0m ${message}`);
}

function parseArgs(argv: string[]): ParsedArgs {
	const out: ParsedArgs = {
		local: false,
		force: false,
		dryRun: false,
		build: false,
		help: false,
		versionOverride: null,
		selected: new Set(),
		overrides: {},
	};

	const flagToPlatform: Record<string, ReleasePlatform> = {
		"--mac": "macos",
		"--macos": "macos",
		"--android": "android",
		"--win": "windows",
		"--windows": "windows",
		"--linux-deb": "linuxDeb",
		"--linux-appimage": "linuxAppImage",
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "-h" || arg === "--help") {
			out.help = true;
		} else if (arg === "--local") {
			out.local = true;
		} else if (arg === "--force") {
			out.force = true;
		} else if (arg === "--dry-run") {
			out.dryRun = true;
		} else if (arg === "--build") {
			out.build = true;
		} else if (arg === "--version") {
			const val = argv[++i];
			if (!val || val.startsWith("-")) die("--version requires a value (e.g. 0.1.0)");
			out.versionOverride = val;
		} else if (arg === "--linux") {
			out.selected.add("linuxDeb");
			out.selected.add("linuxAppImage");
		} else if (arg in flagToPlatform) {
			const platform = flagToPlatform[arg];
			out.selected.add(platform);
			const next = argv[i + 1];
			if (next && !next.startsWith("-")) {
				out.overrides[platform] = resolve(process.cwd(), next);
				i++;
			}
		} else {
			die(`Unknown argument: ${arg} (run with --help)`);
		}
	}

	return out;
}

function readMacVersion(): string | null {
	const p = join(MAC_REPO, "VERSION");
	if (!existsSync(p)) return null;
	const v = readFileSync(p, "utf8").trim();
	return v || null;
}

function readAndroidVersion(): string | null {
	const p = join(ANDROID_REPO, "app/build.gradle.kts");
	if (!existsSync(p)) return null;
	const text = readFileSync(p, "utf8");
	const m = text.match(/versionName\s*=\s*"([^"]+)"/);
	return m ? m[1].trim() : null;
}

function readWinLinuxVersion(): string | null {
	const p = join(WIN_REPO, "src-tauri/tauri.conf.json");
	if (!existsSync(p)) return null;
	try {
		const parsed = JSON.parse(readFileSync(p, "utf8")) as { version?: string };
		return parsed.version?.trim() || null;
	} catch {
		return null;
	}
}

function extractVersionFromName(filename: string): string | null {
	const m = filename.match(/(?:^|[-_v])(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.]+)?)/);
	return m ? m[1] : null;
}

function compareSemverDesc(aName: string, bName: string): number {
	const va = extractVersionFromName(aName);
	const vb = extractVersionFromName(bName);
	if (va && vb && va !== vb) {
		const [aMain, aPre = ""] = va.split("+", 1)[0].split("-", 2);
		const [bMain, bPre = ""] = vb.split("+", 1)[0].split("-", 2);
		const aParts = aMain.split(".").map((n) => Number.parseInt(n, 10));
		const bParts = bMain.split(".").map((n) => Number.parseInt(n, 10));
		for (let i = 0; i < Math.max(aParts.length, bParts.length); i++) {
			const diff = (bParts[i] ?? 0) - (aParts[i] ?? 0);
			if (diff !== 0) return diff;
		}
		if (aPre !== bPre) {
			if (!aPre) return -1;
			if (!bPre) return 1;
			return bPre.localeCompare(aPre, undefined, { numeric: true });
		}
	}
	return bName.localeCompare(aName, undefined, { numeric: true });
}

function findMatchingFile(dirs: string[], extensions: string[], preferredVersion: string | null): string | null {
	const matches: { path: string; name: string }[] = [];
	for (const dir of dirs) {
		if (!existsSync(dir)) continue;
		for (const entry of readdirSync(dir)) {
			const lower = entry.toLowerCase();
			if (extensions.some((ext) => lower.endsWith(ext))) {
				matches.push({ path: join(dir, entry), name: entry });
			}
		}
	}
	if (matches.length === 0) return null;
	if (preferredVersion) {
		const exact = matches.find((m) => m.name.includes(preferredVersion));
		if (exact) return exact.path;
	}
	matches.sort((a, b) => compareSemverDesc(a.name, b.name));
	return matches[0].path;
}

function runForeground(cmd: string, args: string[], cwd: string): void {
	console.log(`\n▶ [${basename(cwd)}] ${cmd} ${args.join(" ")}`);
	const res = spawnSync(cmd, args, { cwd, stdio: "inherit" });
	if (res.status !== 0) {
		die(`Build command failed (${cmd} ${args.join(" ")}) with exit code ${res.status ?? 1}`);
	}
}

function maybeBuild(platforms: Set<ReleasePlatform>): void {
	if (platforms.has("macos")) {
		if (process.platform !== "darwin") die("--build --mac must be run on macOS");
		runForeground("bash", ["Scripts/release.sh"], MAC_REPO);
	}
}

function discoverCandidate(platform: ReleasePlatform, opts: ParsedArgs, required: boolean): Candidate | null {
	const override = opts.overrides[platform];
	if (override) {
		if (!existsSync(override)) die(`File not found for ${platform}: ${override}`);
		const filename = basename(override);
		const version =
			opts.versionOverride ??
			extractVersionFromName(filename) ??
			(platform === "macos"
				? readMacVersion()
				: platform === "android"
					? readAndroidVersion()
					: readWinLinuxVersion()) ??
			die(`Cannot infer version for ${filename}. Pass --version <ver>.`);
		return { platform, filePath: override, filename, version };
	}

	if (platform === "macos") {
		const ver = opts.versionOverride ?? readMacVersion();
		const expected = ver ? join(ROOT_RELEASE_DIR, `StratChat-${ver}-universal.dmg`) : null;
		const filePath =
			expected && existsSync(expected)
				? expected
				: findMatchingFile([ROOT_RELEASE_DIR, join(MAC_REPO, "build")], [".dmg"], ver);
		if (!filePath) {
			if (required) die(`macOS .dmg not found in ${ROOT_RELEASE_DIR}. Build it first or pass --mac <path>.`);
			return null;
		}
		const filename = basename(filePath);
		return {
			platform,
			filePath,
			filename,
			version: ver ?? extractVersionFromName(filename) ?? "unknown",
		};
	}

	if (platform === "android") {
		const ver = opts.versionOverride ?? readAndroidVersion();
		const filePath = findMatchingFile([ROOT_RELEASE_DIR], [".apk"], ver);
		if (!filePath) {
			if (required) die(`Android .apk not found in ${ROOT_RELEASE_DIR}. Pass --android <path>.`);
			return null;
		}
		const filename = basename(filePath);
		return {
			platform,
			filePath,
			filename,
			version: ver ?? extractVersionFromName(filename) ?? "unknown",
		};
	}

	const winVer = opts.versionOverride ?? readWinLinuxVersion();

	if (platform === "windows") {
		const filePath = findMatchingFile([ROOT_RELEASE_DIR], [".exe", ".msi"], winVer);
		if (!filePath) {
			if (required) die(`Windows installer (.exe/.msi) not found in ${ROOT_RELEASE_DIR}. Pass --win <path>.`);
			return null;
		}
		const filename = basename(filePath);
		return {
			platform,
			filePath,
			filename,
			version: winVer ?? extractVersionFromName(filename) ?? "unknown",
		};
	}

	if (platform === "linuxDeb") {
		const filePath = findMatchingFile([ROOT_RELEASE_DIR], [".deb"], winVer);
		if (!filePath) {
			if (required) die(`Linux .deb not found in ${ROOT_RELEASE_DIR}. Pass --linux-deb <path>.`);
			return null;
		}
		const filename = basename(filePath);
		return {
			platform,
			filePath,
			filename,
			version: winVer ?? extractVersionFromName(filename) ?? "unknown",
		};
	}

	const filePath = findMatchingFile([ROOT_RELEASE_DIR], [".appimage"], winVer);
	if (!filePath) {
		if (required) die(`Linux .AppImage not found in ${ROOT_RELEASE_DIR}. Pass --linux-appimage <path>.`);
		return null;
	}
	const filename = basename(filePath);
	return {
		platform,
		filePath,
		filename,
		version: winVer ?? extractVersionFromName(filename) ?? "unknown",
	};
}

function sha256File(filePath: string): Promise<string> {
	return new Promise((ok, no) => {
		const hash = createHash("sha256");
		const stream = createReadStream(filePath);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", no);
		stream.on("end", () => ok(hash.digest("hex")));
	});
}

function checkMacNotarization(dmgPath: string): void {
	if (process.platform !== "darwin") return;
	const res = spawnSync("xcrun", ["stapler", "validate", dmgPath], { stdio: "pipe", encoding: "utf8" });
	if (res.status === 0) {
		console.log(`  \x1b[32m✓\x1b[0m macOS DMG notarization stapled & valid`);
	} else {
		warn(
			`${basename(dmgPath)} does NOT appear to have a stapled Apple notarization ticket. ` +
				`Build via \`make release\` in stratchat_mac.`,
		);
	}
}

function wrangler(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((ok) => {
		const child = spawn("npx", ["wrangler", ...argv], {
			cwd: WORKER_ROOT,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d: Buffer) => {
			stdout += d.toString("utf8");
		});
		child.stderr.on("data", (d: Buffer) => {
			stderr += d.toString("utf8");
		});
		child.on("close", (code) => ok({ code: code ?? 1, stdout, stderr }));
	});
}

async function fetchExistingManifest(whereFlag: string, tempDir: string): Promise<ReleasesManifest> {
	const outPath = join(tempDir, "existing-latest.json");
	const res = await wrangler([
		"r2",
		"object",
		"get",
		`${BUCKET}/${RELEASES_MANIFEST_KEY}`,
		"--file",
		outPath,
		whereFlag,
	]);
	if (res.code !== 0 || !existsSync(outPath)) {
		return { updated_at: "", artifacts: {} };
	}
	try {
		const raw = await readFile(outPath, "utf8");
		const parsed = JSON.parse(raw) as Partial<ReleasesManifest>;
		return {
			updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : "",
			artifacts: parsed.artifacts && typeof parsed.artifacts === "object" ? parsed.artifacts : {},
		};
	} catch {
		return { updated_at: "", artifacts: {} };
	}
}

function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(2)} MB`;
	return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

async function main(): Promise<void> {
	const opts = parseArgs(process.argv.slice(2));
	if (opts.help) {
		printHelp();
		return;
	}

	const allPlatforms: ReleasePlatform[] = ["macos", "android", "windows", "linuxDeb", "linuxAppImage"];
	const autoMode = opts.selected.size === 0;
	const targetPlatforms = autoMode ? new Set(allPlatforms) : opts.selected;

	if (opts.build) {
		if (opts.dryRun) {
			console.log("[dry-run] Skipping --build step.");
		} else {
			maybeBuild(targetPlatforms);
		}
	}

	const candidates: Candidate[] = [];
	for (const p of targetPlatforms) {
		const required = !autoMode && !(p === "linuxDeb" || p === "linuxAppImage");
		const found = discoverCandidate(p, opts, required);
		if (found) {
			if (!RELEASE_FILENAME_RE.test(found.filename)) {
				die(
					`Unsafe filename "${found.filename}" for ${p}. ` +
						`Only ASCII letters, digits, '.', '_', '+', '-' are allowed (no spaces).`,
				);
			}
			candidates.push(found);
		}
	}

	if (candidates.length === 0) {
		die("No local build artifacts found to publish. Build a client first or pass explicit paths (run --help).");
	}

	const whereFlag = opts.local ? "--local" : "--remote";
	console.log(
		`\nStratChat Release Publisher → R2 bucket "${BUCKET}" (${opts.local ? "LOCAL" : "PRODUCTION"}${opts.dryRun ? " · DRY RUN" : ""})\n`,
	);

	const prepared: (Candidate & { size: number; sha256: string; key: string; url: string })[] = [];
	for (const c of candidates) {
		const info = await stat(c.filePath);
		const sha256 = await sha256File(c.filePath);
		const key = releaseObjectKey(c.platform, c.filename);
		const url = releaseDownloadUrl(c.platform, c.filename);
		console.log(`• [${c.platform}] v${c.version}  ${c.filename}  (${formatSize(info.size)})`);
		console.log(`    file:   ${c.filePath}`);
		console.log(`    sha256: ${sha256}`);
		console.log(`    url:    ${SITE_ORIGIN}${url}`);
		if (c.platform === "macos") checkMacNotarization(c.filePath);
		prepared.push({ ...c, size: info.size, sha256, key, url });
	}

	if (opts.dryRun) {
		console.log("\n[dry-run] No objects were uploaded.\n");
		return;
	}

	const tempDir = await mkdtemp(join(tmpdir(), "stratchat-release-"));
	try {
		console.log("\nReading existing manifest from R2…");
		const manifest = await fetchExistingManifest(whereFlag, tempDir);
		const now = new Date().toISOString();

		for (const item of prepared) {
			const existing = manifest.artifacts[item.platform];
			if (existing && existing.filename === item.filename) {
				if (existing.sha256 === item.sha256 && !opts.force) {
					console.log(`  ↷ [${item.platform}] ${item.filename} already live with identical sha256, skipping upload.`);
					continue;
				}
				if (existing.sha256 !== item.sha256 && !opts.force) {
					die(
						`Refusing to overwrite "${item.filename}" for ${item.platform} (different sha256). ` +
							`Bump the version or pass --force.`,
					);
				}
			}

			console.log(`\nUploading [${item.platform}] → ${BUCKET}/${item.key}…`);
			const putRes = await wrangler([
				"r2",
				"object",
				"put",
				`${BUCKET}/${item.key}`,
				"--file",
				item.filePath,
				"--content-type",
				releaseContentType(item.filename),
				"--cache-control",
				"public, max-age=31536000, immutable",
				whereFlag,
			]);
			if (putRes.code !== 0) {
				die(`Failed to upload ${item.key}:\n${putRes.stderr || putRes.stdout}`);
			}
			console.log(`  \x1b[32m✓\x1b[0m Uploaded ${item.filename}`);

			const artifact: ReleaseArtifact = {
				version: item.version,
				filename: item.filename,
				url: item.url,
				size: item.size,
				sha256: item.sha256,
				published_at: now,
			};
			manifest.artifacts[item.platform] = artifact;
		}

		manifest.updated_at = now;
		const manifestPath = join(tempDir, "latest.json");
		await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

		console.log(`\nPublishing manifest → ${BUCKET}/${RELEASES_MANIFEST_KEY}…`);
		const manRes = await wrangler([
			"r2",
			"object",
			"put",
			`${BUCKET}/${RELEASES_MANIFEST_KEY}`,
			"--file",
			manifestPath,
			"--content-type",
			"application/json; charset=utf-8",
			"--cache-control",
			"public, max-age=60",
			whereFlag,
		]);
		if (manRes.code !== 0) {
			die(`Failed to upload manifest:\n${manRes.stderr || manRes.stdout}`);
		}

		console.log("\n\x1b[32m✓ Release published!\x1b[0m\n");
		console.log("Live download links:");
		for (const [platform, art] of Object.entries(manifest.artifacts)) {
			if (!art) continue;
			console.log(`  • ${platform.padEnd(14)} v${art.version.padEnd(8)} ${SITE_ORIGIN}${art.url}`);
			console.log(`    ${"".padEnd(23)} ${SITE_ORIGIN}/downloads/${platform}/latest`);
		}
		console.log(`\nManifest: ${SITE_ORIGIN}/api/v1/releases\n`);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

void main();
