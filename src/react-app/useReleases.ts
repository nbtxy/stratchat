import { useEffect, useState } from "react";
import type { ReleaseArtifact, ReleasePlatform, ReleasesManifest } from "../shared/releases";

let cachedManifest: ReleasesManifest | null = null;
let inflight: Promise<ReleasesManifest> | null = null;

function fetchManifest(): Promise<ReleasesManifest> {
	if (cachedManifest) return Promise.resolve(cachedManifest);
	if (!inflight) {
		inflight = fetch("/api/v1/releases", { headers: { accept: "application/json" } })
			.then(async (res) => {
				if (!res.ok) return { updated_at: "", artifacts: {} };
				const data = (await res.json()) as Partial<ReleasesManifest>;
				const manifest: ReleasesManifest = {
					updated_at: typeof data.updated_at === "string" ? data.updated_at : "",
					artifacts: data.artifacts && typeof data.artifacts === "object" ? data.artifacts : {},
				};
				cachedManifest = manifest;
				return manifest;
			})
			.catch(() => ({ updated_at: "", artifacts: {} }))
			.finally(() => {
				inflight = null;
			});
	}
	return inflight;
}

/**
 * Loads the live multi-platform release manifest from `/api/v1/releases`
 * (backed by the `stratchat-releases` R2 bucket). Uploading a new binary with
 * `npm run release` immediately lights up the corresponding download buttons
 * without redeploying the site.
 */
export function useReleases(): Partial<Record<ReleasePlatform, ReleaseArtifact>> {
	const [artifacts, setArtifacts] = useState<Partial<Record<ReleasePlatform, ReleaseArtifact>>>(
		() => cachedManifest?.artifacts ?? {},
	);

	useEffect(() => {
		let cancelled = false;
		void fetchManifest().then((m) => {
			if (!cancelled) setArtifacts(m.artifacts);
		});
		return () => {
			cancelled = true;
		};
	}, []);

	return artifacts;
}

export function formatReleaseSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
