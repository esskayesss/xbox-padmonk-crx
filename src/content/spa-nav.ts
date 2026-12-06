// Event-driven SPA navigation watcher for content scripts.
// Prefers Navigation API ('currententrychange') + popstate/hashchange so
// client-side route transitions react immediately without polling timers; falls
// back to a bounded interval only when window.navigation is unavailable.

export interface NavigationLike {
	addEventListener(type: 'currententrychange', listener: () => void): void;
	removeEventListener(type: 'currententrychange', listener: () => void): void;
}

export interface SpaNavTarget {
	location: { href: string; pathname: string };
	navigation?: NavigationLike;
	addEventListener(type: 'popstate' | 'hashchange', listener: () => void): void;
	removeEventListener(type: 'popstate' | 'hashchange', listener: () => void): void;
}

export interface WatchSpaNavigationOptions {
	getKey?: (target: SpaNavTarget) => string;
	fallbackIntervalMs?: number;
	target?: SpaNavTarget;
}

/** Watch client-side navigation and invoke `onChange` once per unique key transition. */
export function watchSpaNavigation(
	onChange: (nextKey: string, prevKey: string) => void,
	options: WatchSpaNavigationOptions = {},
): () => void {
	const target = options.target ?? (window as unknown as SpaNavTarget);
	const getKey = options.getKey ?? ((t: SpaNavTarget) => t.location.href);
	const fallbackIntervalMs = options.fallbackIntervalMs ?? 1000;

	let lastKey = getKey(target);
	let disposed = false;

	const check = (): void => {
		if (disposed) return;
		const nextKey = getKey(target);
		if (nextKey === lastKey) return;
		const prevKey = lastKey;
		lastKey = nextKey;
		onChange(nextKey, prevKey);
	};

	const nav = target.navigation;
	const hasNavigationApi =
		nav != null &&
		typeof nav.addEventListener === 'function' &&
		typeof nav.removeEventListener === 'function';

	if (hasNavigationApi) {
		nav.addEventListener('currententrychange', check);
	}
	target.addEventListener('popstate', check);
	target.addEventListener('hashchange', check);

	const fallbackTimer = hasNavigationApi ? null : setInterval(check, fallbackIntervalMs);

	return () => {
		if (disposed) return;
		disposed = true;
		if (hasNavigationApi) {
			try {
				nav.removeEventListener('currententrychange', check);
			} catch {
				/* ignore */
			}
		}
		try {
			target.removeEventListener('popstate', check);
			target.removeEventListener('hashchange', check);
		} catch {
			/* ignore */
		}
		if (fallbackTimer !== null) clearInterval(fallbackTimer);
	};
}
