import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { LandingPage } from "./LandingPage";

function isWebPath(pathname: string) {
	return pathname === "/web" || pathname.startsWith("/web/");
}

function Root() {
	const [web, setWeb] = useState(() => isWebPath(window.location.pathname));

	useEffect(() => {
		const onPopState = () => setWeb(isWebPath(window.location.pathname));
		window.addEventListener("popstate", onPopState);
		return () => window.removeEventListener("popstate", onPopState);
	}, []);

	if (!web) {
		return (
			<LandingPage
				onOpenWeb={() => {
					window.history.pushState(null, "", "/web");
					setWeb(true);
					window.scrollTo(0, 0);
				}}
			/>
		);
	}

	return (
		<App
			onBackHome={() => {
				window.history.pushState(null, "", "/");
				setWeb(false);
				window.scrollTo(0, 0);
			}}
		/>
	);
}

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<Root />
	</StrictMode>,
);
