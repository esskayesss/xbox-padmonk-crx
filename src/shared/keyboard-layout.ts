// Best-effort wrapper around the Keyboard API's getLayoutMap() so non-QWERTY
// users (AZERTY, QWERTZ, etc.) see layout-accurate key labels while physical
// KeyboardEvent.code remains the matching/binding identity.

interface KeyboardLayoutMapLike {
	entries(): IterableIterator<[string, string]>;
}

interface KeyboardApiLike {
	getLayoutMap?: () => Promise<KeyboardLayoutMapLike>;
	lock?: (keyCodes?: string[]) => Promise<void>;
	addEventListener?: (type: string, listener: () => void) => void;
	removeEventListener?: (type: string, listener: () => void) => void;
}

/** True when the browser exposes the Keyboard Lock API (`navigator.keyboard.lock`). */
export function supportsKeyboardLock(
	nav: { keyboard?: { lock?: unknown } } | undefined = globalThis.navigator as
		| (Navigator & { keyboard?: { lock?: unknown } })
		| undefined,
): boolean {
	try {
		return typeof nav?.keyboard?.lock === 'function';
	} catch {
		return false;
	}
}

/**
 * True when the platform typically has a physical Right Control key (`R-Ctrl`).
 * Apple MacBook and Magic Keyboards omit Right Control, so macOS falls back to Shift+F8.
 */
export function supportsRightControlUnlock(
	nav:
		| {
				userAgentData?: { platform?: unknown };
				platform?: unknown;
				userAgent?: unknown;
		  }
		| undefined = globalThis.navigator as
		| (Navigator & { userAgentData?: { platform?: unknown } })
		| undefined,
): boolean {
	try {
		const platform =
			typeof nav?.userAgentData?.platform === 'string' && nav.userAgentData.platform
				? nav.userAgentData.platform
				: typeof nav?.platform === 'string' && nav.platform
					? nav.platform
					: typeof nav?.userAgent === 'string'
						? nav.userAgent
						: '';
		return !/mac/i.test(platform);
	} catch {
		return true;
	}
}

let cachedMap: ReadonlyMap<string, string> | undefined;
let inFlight: Promise<ReadonlyMap<string, string> | undefined> | null = null;

function keyboardApi(): KeyboardApiLike | undefined {
	try {
		return (globalThis.navigator as (Navigator & { keyboard?: KeyboardApiLike }) | undefined)
			?.keyboard;
	} catch {
		return undefined;
	}
}

/** Return the most recently resolved KeyboardLayoutMap snapshot, if any. */
export function getCachedKeyboardLayoutMap(): ReadonlyMap<string, string> | undefined {
	return cachedMap;
}

/**
 * Load and cache the current KeyboardLayoutMap. Returns `undefined` cleanly
 * when the API is unavailable (non-Chromium, Node/Vitest) or blocked (iframes).
 */
export function loadKeyboardLayoutMap(
	forceRefresh = false,
): Promise<ReadonlyMap<string, string> | undefined> {
	if (!forceRefresh && cachedMap) return Promise.resolve(cachedMap);
	if (!forceRefresh && inFlight) return inFlight;

	const api = keyboardApi();
	if (typeof api?.getLayoutMap !== 'function') {
		return Promise.resolve(undefined);
	}

	let promise: Promise<KeyboardLayoutMapLike>;
	try {
		promise = api.getLayoutMap();
	} catch {
		return Promise.resolve(undefined);
	}

	const pending = Promise.resolve(promise)
		.then((layoutMap) => {
			if (!layoutMap || typeof layoutMap.entries !== 'function') return cachedMap;
			const next = new Map<string, string>();
			for (const [code, value] of layoutMap.entries()) {
				if (typeof code === 'string' && typeof value === 'string') {
					next.set(code, value);
				}
			}
			cachedMap = next;
			return cachedMap;
		})
		.catch(() => cachedMap)
		.finally(() => {
			if (inFlight === pending) inFlight = null;
		});

	inFlight = pending;
	return pending;
}

/**
 * Subscribe to keyboard layout changes and emit the resolved map as soon as
 * available. Attaches `layoutchange` best-effort where supported (in current
 * Chromium builds OS layout changes take effect on reload). Returns an
 * unsubscribe callback that detaches any listener.
 */
export function subscribeKeyboardLayout(
	onChange: (map: ReadonlyMap<string, string> | undefined) => void,
): () => void {
	let active = true;
	const emit = (map: ReadonlyMap<string, string> | undefined): void => {
		if (active) onChange(map);
	};

	if (cachedMap) emit(cachedMap);
	void loadKeyboardLayoutMap().then((map) => {
		if (map) emit(map);
	});

	const api = keyboardApi();
	const onLayoutChange = (): void => {
		void loadKeyboardLayoutMap(true).then((map) => {
			if (map) emit(map);
		});
	};
	try {
		api?.addEventListener?.('layoutchange', onLayoutChange);
	} catch {
		/* ignore */
	}

	return () => {
		active = false;
		try {
			api?.removeEventListener?.('layoutchange', onLayoutChange);
		} catch {
			/* ignore */
		}
	};
}
