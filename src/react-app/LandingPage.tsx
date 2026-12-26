import { useState, type MouseEvent } from "react";
import { locale, t, useLanguage } from "./i18n";
import { formatReleaseSize, useReleases } from "./useReleases";
import "./landing.css";

const GITHUB_URL = "https://github.com/nbtxy/stratchat";
const CLIENT_GITHUB_URL = "https://github.com/nbtxy/stratchat_client";
const CLONE_CMD = "git clone https://github.com/nbtxy/stratchat.git";

interface LandingPageProps {
	onOpenWeb: () => void;
}

const LANG_OPTIONS = [
	{ value: "en", label: "EN" },
	{ value: "zh-Hans", label: "简" },
	{ value: "zh-Hant", label: "繁" },
] as const;

export function LandingPage({ onOpenWeb }: LandingPageProps) {
	const { select } = useLanguage();
	const currentLang = locale();
	const [copied, setCopied] = useState(false);
	const releases = useReleases();
	const macRelease = releases.macos;
	const otherReleases = [
		{ key: "android", label: "Android .apk", artifact: releases.android },
		{ key: "windows", label: "Windows", artifact: releases.windows },
		{ key: "linuxDeb", label: "Linux .deb", artifact: releases.linuxDeb },
		{ key: "linuxAppImage", label: "Linux AppImage", artifact: releases.linuxAppImage },
	].filter((item): item is { key: string; label: string; artifact: NonNullable<typeof item.artifact> } =>
		Boolean(item.artifact),
	);

	function handleOpenWeb(e: MouseEvent<HTMLAnchorElement>) {
		if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
		e.preventDefault();
		onOpenWeb();
	}

	async function handleCopyClone() {
		try {
			await navigator.clipboard.writeText(CLONE_CMD);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1800);
		} catch {
			/* Clipboard unavailable in non-secure context. */
		}
	}

	return (
		<div className="landing">
			<header className="landing-header">
				<div className="landing-container landing-header-inner">
					<a className="landing-brand" href="/">
						<img src="/favicon-192.png" alt="StratChat" width={30} height={30} />
						<span>StratChat</span>
					</a>
					<nav className="landing-nav" aria-label="Primary">
						<a href="#features">{t("landing.nav.features")}</a>
						<a href="#architecture">{t("landing.nav.architecture")}</a>
						<a href="#platforms">{t("landing.nav.platforms")}</a>
						<a href={GITHUB_URL} target="_blank" rel="noreferrer">
							{t("landing.nav.github")}
						</a>
					</nav>
					<div className="landing-header-actions">
						<div className="landing-lang" role="group" aria-label={t("settings.language")}>
							{LANG_OPTIONS.map((opt) => (
								<button
									key={opt.value}
									type="button"
									className={currentLang === opt.value ? "active" : undefined}
									onClick={() => select(opt.value)}
								>
									{opt.label}
								</button>
							))}
						</div>
						<a className="landing-btn landing-btn-primary landing-btn-sm" href="/web" onClick={handleOpenWeb}>
							{t("landing.nav.openWeb")}
						</a>
					</div>
				</div>
			</header>

			<main>
				<section className="landing-hero">
					<div className="landing-container">
						<div className="landing-hero-copy">
							<span className="landing-badge">
								<span className="landing-badge-dot" aria-hidden="true" />
								{t("landing.badge")}
							</span>
							<h1>{t("landing.hero.title")}</h1>
							<p className="landing-hero-sub">{t("landing.hero.subtitle")}</p>
							<div className="landing-hero-cta">
								<a className="landing-btn landing-btn-primary" href="/web" onClick={handleOpenWeb}>
									{t("landing.hero.ctaPrimary")}
									<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
										<path
											d="M3.5 8h9m0 0-3.5-3.5M12.5 8 9 11.5"
											stroke="currentColor"
											strokeWidth="1.6"
											strokeLinecap="round"
											strokeLinejoin="round"
										/>
									</svg>
								</a>
								<a className="landing-btn landing-btn-secondary" href="#platforms">
									<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
										<path
											d="M12 3v12m0 0-4.5-4.5M12 15l4.5-4.5M4 19h16"
											stroke="currentColor"
											strokeWidth="1.8"
											strokeLinecap="round"
											strokeLinejoin="round"
										/>
									</svg>
									{macRelease ? t("landing.hero.ctaDownloadMac") : t("landing.hero.ctaDownload")}
								</a>
								<a
									className="landing-btn landing-btn-secondary"
									href={GITHUB_URL}
									target="_blank"
									rel="noreferrer"
								>
									<svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
										<path d="M12 2C6.48 2 2 6.58 2 12.26c0 4.54 2.87 8.39 6.84 9.75.5.09.68-.22.68-.49 0-.24-.01-.88-.01-1.72-2.78.62-3.37-1.37-3.37-1.37-.45-1.18-1.11-1.5-1.11-1.5-.91-.64.07-.63.07-.63 1 .07 1.53 1.06 1.53 1.06.9 1.57 2.35 1.12 2.92.85.09-.67.35-1.12.64-1.38-2.22-.26-4.56-1.14-4.56-5.06 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.3.1-2.71 0 0 .84-.27 2.75 1.05A9.3 9.3 0 0 1 12 6.84c.85 0 1.71.12 2.51.35 1.91-1.32 2.75-1.05 2.75-1.05.55 1.41.2 2.45.1 2.71.64.72 1.03 1.63 1.03 2.75 0 3.93-2.34 4.8-4.57 5.05.36.32.68.94.68 1.9 0 1.37-.01 2.48-.01 2.82 0 .27.18.59.69.49A10.27 10.27 0 0 0 22 12.26C22 6.58 17.52 2 12 2Z" />
									</svg>
									{t("landing.hero.ctaSecondary")}
								</a>
							</div>
						</div>

						<div className="landing-preview-shell" aria-hidden="true">
							<div className="landing-preview-bar">
								<span className="dot red" />
								<span className="dot yellow" />
								<span className="dot green" />
								<span className="landing-preview-url">stratchat.app/web</span>
							</div>
							<div className="landing-preview-body">
								<aside className="mock-rail">
									<div className="mock-rail-logo">
										<img src="/favicon-192.png" alt="" width={26} height={26} />
									</div>
									<div className="mock-rail-item active">
										<svg width="18" height="18" viewBox="0 0 24 24" fill="none">
											<path
												d="M4 12a8 8 0 1 1 3.2 6.4L3 20l1.6-4.2A7.96 7.96 0 0 1 4 12Z"
												stroke="currentColor"
												strokeWidth="1.8"
												strokeLinejoin="round"
											/>
										</svg>
									</div>
									<div className="mock-rail-item">
										<svg width="18" height="18" viewBox="0 0 24 24" fill="none">
											<path
												d="M16 19v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1m11-11a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Zm6 11v-1a3.5 3.5 0 0 0-2.5-3.35M16 4.7a3.5 3.5 0 0 1 0 6.6"
												stroke="currentColor"
												strokeWidth="1.7"
												strokeLinecap="round"
											/>
										</svg>
									</div>
									<div className="mock-rail-item">
										<svg width="18" height="18" viewBox="0 0 24 24" fill="none">
											<circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.7" />
											<path
												d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"
												stroke="currentColor"
												strokeWidth="1.5"
											/>
										</svg>
									</div>
								</aside>

								<aside className="mock-list">
									<div className="mock-list-head">{t("nav.chats")}</div>
									<div className="mock-conv active">
										<div className="mock-av group">CE</div>
										<div className="mock-conv-meta">
											<div className="mock-conv-row">
												<strong>{t("landing.mock.channelEng")}</strong>
												<span>16:42</span>
											</div>
											<p>{t("landing.mock.msg3")}</p>
										</div>
									</div>
									<div className="mock-conv">
										<div className="mock-av">AC</div>
										<div className="mock-conv-meta">
											<div className="mock-conv-row">
												<strong>{t("landing.mock.dmAlex")}</strong>
												<span>15:18</span>
											</div>
											<p>{t("landing.mock.msg2")}</p>
										</div>
									</div>
									<div className="mock-conv">
										<div className="mock-av group">PD</div>
										<div className="mock-conv-meta">
											<div className="mock-conv-row">
												<strong>{t("landing.mock.channelDesign")}</strong>
												<span>11:05</span>
											</div>
											<p>UI spec v2.pdf</p>
										</div>
									</div>
								</aside>

								<div className="mock-chat">
									<div className="mock-chat-head">
										<div>
											<strong>{t("landing.mock.previewLabel")}</strong>
											<span className="mock-chat-status">{t("landing.mock.online")}</span>
										</div>
										<span className="mock-pill">SQLite WAL · WS</span>
									</div>
									<div className="mock-messages">
										<div className="mock-msg">
											<div className="mock-av sm">AC</div>
											<div className="mock-bubble">{t("landing.mock.msg1")}</div>
										</div>
										<div className="mock-msg mine">
											<div className="mock-bubble">{t("landing.mock.msg2")}</div>
										</div>
										<div className="mock-msg">
											<div className="mock-av sm group">SC</div>
											<div className="mock-bubble">{t("landing.mock.msg3")}</div>
										</div>
									</div>
									<div className="mock-composer">
										<span>{t("landing.mock.inputPlaceholder")}</span>
										<div className="mock-send">{t("common.send")}</div>
									</div>
								</div>
							</div>
						</div>
					</div>
				</section>

				<section id="features" className="landing-section">
					<div className="landing-container">
						<div className="landing-section-head">
							<h2>{t("landing.features.title")}</h2>
							<p>{t("landing.features.subtitle")}</p>
						</div>
						<div className="landing-grid-3">
							<article className="landing-card">
								<div className="landing-icon">
									<svg width="20" height="20" viewBox="0 0 24 24" fill="none">
										<path d="M13 2 3 14h8l-1 8 10-12h-8l1-8Z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
									</svg>
								</div>
								<h3>{t("landing.feature.syncTitle")}</h3>
								<p>{t("landing.feature.syncDesc")}</p>
							</article>
							<article className="landing-card">
								<div className="landing-icon">
									<svg width="20" height="20" viewBox="0 0 24 24" fill="none">
										<path d="M22 2 11 13M22 2l-7 20-4-9-9-4 20-7Z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
									</svg>
								</div>
								<h3>{t("landing.feature.outboxTitle")}</h3>
								<p>{t("landing.feature.outboxDesc")}</p>
							</article>
							<article className="landing-card">
								<div className="landing-icon">
									<svg width="20" height="20" viewBox="0 0 24 24" fill="none">
										<circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.8" />
										<path d="M3 12h18M12 3a14.5 14.5 0 0 1 0 18M12 3a14.5 14.5 0 0 0 0 18" stroke="currentColor" strokeWidth="1.6" />
									</svg>
								</div>
								<h3>{t("landing.feature.edgeTitle")}</h3>
								<p>{t("landing.feature.edgeDesc")}</p>
							</article>
							<article className="landing-card">
								<div className="landing-icon">
									<svg width="20" height="20" viewBox="0 0 24 24" fill="none">
										<rect x="3" y="5" width="18" height="14" rx="2.5" stroke="currentColor" strokeWidth="1.8" />
										<path d="m10 9.5 5 2.5-5 2.5v-5Z" fill="currentColor" />
									</svg>
								</div>
								<h3>{t("landing.feature.mediaTitle")}</h3>
								<p>{t("landing.feature.mediaDesc")}</p>
							</article>
							<article className="landing-card">
								<div className="landing-icon">
									<svg width="20" height="20" viewBox="0 0 24 24" fill="none">
										<path d="M17 20v-1.5a3.5 3.5 0 0 0-3.5-3.5h-7A3.5 3.5 0 0 0 3 18.5V20m10-12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Zm8 12v-1.5a3.5 3.5 0 0 0-2.5-3.35M16 4.7a3.5 3.5 0 0 1 0 6.6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
									</svg>
								</div>
								<h3>{t("landing.feature.groupsTitle")}</h3>
								<p>{t("landing.feature.groupsDesc")}</p>
							</article>
							<article className="landing-card">
								<div className="landing-icon">
									<svg width="20" height="20" viewBox="0 0 24 24" fill="none">
										<path d="m8 17-5-5 5-5m8 10 5-5-5-5m-2-2-4 14" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
									</svg>
								</div>
								<h3>{t("landing.feature.openTitle")}</h3>
								<p>{t("landing.feature.openDesc")}</p>
							</article>
						</div>
					</div>
				</section>

				<section id="architecture" className="landing-section landing-section-alt">
					<div className="landing-container">
						<div className="landing-section-head">
							<h2>{t("landing.arch.title")}</h2>
							<p>{t("landing.arch.subtitle")}</p>
						</div>
						<div className="landing-arch-grid">
							<div className="landing-arch-card">
								<span className="landing-arch-step">01</span>
								<h3>{t("landing.arch.edgeTitle")}</h3>
								<p>{t("landing.arch.edgeDesc")}</p>
								<div className="landing-tags">
									<span>Workers</span>
									<span>Durable Objects</span>
									<span>D1</span>
									<span>R2</span>
								</div>
							</div>
							<div className="landing-arch-card">
								<span className="landing-arch-step">02</span>
								<h3>{t("landing.arch.coreTitle")}</h3>
								<p>{t("landing.arch.coreDesc")}</p>
								<div className="landing-tags">
									<span>C++20</span>
									<span>SQLite WAL</span>
									<span>Outbox</span>
									<span>C11 FFI</span>
								</div>
							</div>
							<div className="landing-arch-card">
								<span className="landing-arch-step">03</span>
								<h3>{t("landing.arch.clientsTitle")}</h3>
								<p>{t("landing.arch.clientsDesc")}</p>
								<div className="landing-tags">
									<span>iOS</span>
									<span>macOS</span>
									<span>Web SPA</span>
									<span>Cross-Platform</span>
								</div>
							</div>
						</div>
					</div>
				</section>

				<section id="platforms" className="landing-section">
					<div className="landing-container">
						<div className="landing-section-head">
							<h2>{t("landing.platforms.title")}</h2>
							<p>{t("landing.platforms.subtitle")}</p>
						</div>
						<div className="landing-grid-2">
							<article className="landing-platform-card featured">
								<div className="landing-platform-top">
									<h3>{t("landing.platform.webTitle")}</h3>
									<span className="landing-status ready">{t("landing.platform.statusReady")}</span>
								</div>
								<p>{t("landing.platform.webDesc")}</p>
								<a className="landing-btn landing-btn-primary landing-btn-sm" href="/web" onClick={handleOpenWeb}>
									{t("landing.platform.webAction")}
								</a>
							</article>
							<article className={`landing-platform-card${macRelease ? " featured" : ""}`}>
								<div className="landing-platform-top">
									<h3>{t("landing.platform.macTitle")}</h3>
									<span className={`landing-status${macRelease ? " ready" : ""}`}>
										{macRelease ? `v${macRelease.version}` : t("landing.platform.statusSource")}
									</span>
								</div>
								<p>{t("landing.platform.macDesc")}</p>
								{macRelease ? (
									<>
										<div className="landing-platform-meta">
											{t("landing.platform.macMeta")} · {formatReleaseSize(macRelease.size)}
										</div>
										<div className="landing-platform-actions">
											<a
												className="landing-btn landing-btn-primary landing-btn-sm"
												href={macRelease.url}
												download={macRelease.filename}
											>
												{t("landing.platform.macDownload")}
											</a>
											<a
												className="landing-btn landing-btn-secondary landing-btn-sm"
												href={CLIENT_GITHUB_URL}
												target="_blank"
												rel="noreferrer"
											>
												{t("landing.platform.appleAction")}
											</a>
										</div>
									</>
								) : (
									<a
										className="landing-btn landing-btn-secondary landing-btn-sm"
										href={CLIENT_GITHUB_URL}
										target="_blank"
										rel="noreferrer"
									>
										{t("landing.platform.appleAction")}
									</a>
								)}
							</article>
							<article className="landing-platform-card">
								<div className="landing-platform-top">
									<h3>{t("landing.platform.iosTitle")}</h3>
									<span className="landing-status">{t("landing.platform.statusSource")}</span>
								</div>
								<p>{t("landing.platform.iosDesc")}</p>
								<a
									className="landing-btn landing-btn-secondary landing-btn-sm"
									href={CLIENT_GITHUB_URL}
									target="_blank"
									rel="noreferrer"
								>
									{t("landing.platform.appleAction")}
								</a>
							</article>
							<article className="landing-platform-card">
								<div className="landing-platform-top">
									<h3>{t("landing.platform.moreTitle")}</h3>
									<span className={`landing-status${otherReleases.length > 0 ? " ready" : ""}`}>
										{otherReleases.length > 0
											? t("landing.platform.statusReady")
											: t("landing.platform.statusUpcoming")}
									</span>
								</div>
								<p>{t("landing.platform.moreDesc")}</p>
								{otherReleases.length > 0 ? (
									<div className="landing-platform-actions">
										{otherReleases.map(({ key, label, artifact }) => (
											<a
												key={key}
												className="landing-btn landing-btn-primary landing-btn-sm"
												href={artifact.url}
												download={artifact.filename}
											>
												{label} (v{artifact.version})
											</a>
										))}
									</div>
								) : (
									<a
										className="landing-btn landing-btn-secondary landing-btn-sm"
										href={CLIENT_GITHUB_URL}
										target="_blank"
										rel="noreferrer"
									>
										{t("landing.platform.moreAction")}
									</a>
								)}
							</article>
						</div>
					</div>
				</section>

				<section className="landing-section landing-cta-section">
					<div className="landing-container">
						<div className="landing-cta-box">
							<h2>{t("landing.cta.title")}</h2>
							<p>{t("landing.cta.subtitle")}</p>
							<div className="landing-code-row">
								<code>{CLONE_CMD}</code>
								<button type="button" onClick={handleCopyClone}>
									{copied ? t("landing.cta.copied") : t("landing.cta.copy")}
								</button>
							</div>
							<div className="landing-hero-cta">
								<a className="landing-btn landing-btn-white" href="/web" onClick={handleOpenWeb}>
									{t("landing.cta.openWeb")}
								</a>
								<a
									className="landing-btn landing-btn-ghost"
									href={GITHUB_URL}
									target="_blank"
									rel="noreferrer"
								>
									{t("landing.cta.viewGithub")}
								</a>
							</div>
						</div>
					</div>
				</section>
			</main>

			<footer className="landing-footer">
				<div className="landing-container landing-footer-inner">
					<div className="landing-footer-brand">
						<img src="/favicon-192.png" alt="" width={22} height={22} />
						<strong>StratChat</strong>
						<span>· {t("landing.footer.rights")}</span>
					</div>
					<div className="landing-footer-links">
						<a href="/web" onClick={handleOpenWeb}>
							{t("landing.footer.webApp")}
						</a>
						<a href={GITHUB_URL} target="_blank" rel="noreferrer">
							GitHub
						</a>
						<span>{t("landing.footer.license")}</span>
					</div>
				</div>
			</footer>
		</div>
	);
}
