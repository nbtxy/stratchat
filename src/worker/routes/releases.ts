import { Hono, type Context } from "hono";
import {
	isReleasePlatform,
	RELEASE_FILENAME_RE,
	releaseContentType,
	releaseObjectKey,
	RELEASES_MANIFEST_KEY,
	type ReleasesManifest,
} from "../../shared/releases";
import type { AppEnv, Env } from "../env";

/**
 * Serves published client installers directly from the `RELEASES` R2 bucket on
 * the apex (`stratchat.app`), so shipping a new macOS/Android/Windows/Linux
 * build requires neither an extra custom domain nor a Worker redeploy.
 *
 * Routes:
 *   GET  /api/v1/releases                 manifest JSON (cached 60s)
 *   GET  /downloads/:platform/latest      302 redirect to the current binary
 *   GET  /downloads/:platform/:filename   immutable binary stream (Range + ETag)
 *   HEAD /downloads/:platform/:filename   metadata only
 */
export const releaseRoutes = new Hono<AppEnv>();

async function readManifest(env: Env): Promise<ReleasesManifest> {
	if (!env.RELEASES) {
		return { updated_at: "", artifacts: {} };
	}
	const obj = await env.RELEASES.get(RELEASES_MANIFEST_KEY);
	if (!obj) {
		return { updated_at: "", artifacts: {} };
	}
	try {
		const parsed = (await obj.json()) as Partial<ReleasesManifest>;
		return {
			updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : "",
			artifacts: parsed.artifacts && typeof parsed.artifacts === "object" ? parsed.artifacts : {},
		};
	} catch {
		return { updated_at: "", artifacts: {} };
	}
}

releaseRoutes.get("/api/v1/releases", async (c) => {
	const manifest = await readManifest(c.env);
	return c.json(manifest, 200, {
		"cache-control": "public, max-age=60, stale-while-revalidate=300",
	});
});

releaseRoutes.get("/downloads/:platform/latest", async (c) => {
	const platform = c.req.param("platform");
	if (!isReleasePlatform(platform)) return c.notFound();

	const manifest = await readManifest(c.env);
	const artifact = manifest.artifacts[platform];
	if (!artifact?.url) return c.notFound();

	return c.redirect(artifact.url, 302);
});

async function serveBinary(c: Context<AppEnv>, headOnly: boolean): Promise<Response> {
	if (!c.env.RELEASES) return c.notFound();

	const platform = c.req.param("platform") ?? "";
	const filename = c.req.param("filename") ?? "";
	if (!isReleasePlatform(platform) || !RELEASE_FILENAME_RE.test(filename)) {
		return c.notFound();
	}

	const key = releaseObjectKey(platform, filename);

	if (headOnly) {
		const meta = await c.env.RELEASES.head(key);
		if (!meta) return c.notFound();
		const headers = new Headers();
		headers.set("content-type", meta.httpMetadata?.contentType ?? releaseContentType(filename));
		headers.set("content-length", String(meta.size));
		headers.set("etag", meta.httpEtag);
		headers.set("accept-ranges", "bytes");
		headers.set("content-disposition", `attachment; filename="${filename}"`);
		headers.set("cache-control", "public, max-age=31536000, immutable");
		return new Response(null, { status: 200, headers });
	}

	const rangeHeader = c.req.header("range");
	const object = await c.env.RELEASES.get(key, {
		range: c.req.raw.headers,
		onlyIf: c.req.raw.headers,
	});
	if (!object) return c.notFound();

	const headers = new Headers();
	headers.set("content-type", object.httpMetadata?.contentType ?? releaseContentType(filename));
	headers.set("etag", object.httpEtag);
	headers.set("accept-ranges", "bytes");
	headers.set("content-disposition", `attachment; filename="${filename}"`);
	headers.set("cache-control", "public, max-age=31536000, immutable");

	// `onlyIf` precondition failed (e.g. If-None-Match matched) -> 304 Not Modified.
	if (!("body" in object)) {
		return new Response(null, { status: 304, headers });
	}

	let status = 200;
	if (rangeHeader && object.range && "offset" in object.range && object.range.offset !== undefined) {
		const offset = object.range.offset;
		const length = object.range.length ?? object.size - offset;
		const end = offset + length - 1;
		headers.set("content-range", `bytes ${offset}-${end}/${object.size}`);
		headers.set("content-length", String(length));
		status = 206;
	} else {
		headers.set("content-length", String(object.size));
	}

	return new Response(object.body, { status, headers });
}

releaseRoutes.get("/downloads/:platform/:filename", (c) => serveBinary(c, false));
releaseRoutes.on("HEAD", "/downloads/:platform/:filename", (c) => serveBinary(c, true));
