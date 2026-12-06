import disabledIcon16 from '../../icons/icon-disabled-16.png?url';
import disabledIcon32 from '../../icons/icon-disabled-32.png?url';
import disabledIcon48 from '../../icons/icon-disabled-48.png?url';
import disabledIcon128 from '../../icons/icon-disabled-128.png?url';
import type { ProfilesState, SeenGame, SeenGameObservation } from '../core/profiles';
import { imageKindRank } from '../core/game-art';
import { fetchDisplayCatalogMetadata } from '../shared/display-catalog';
import { isAuthorityAdvance, onProfilesChanged } from '../shared/profiles-storage';
import { ProfilesMutationOwner } from './profiles-mutations';
import { detectGameSurface, gameRefFromPath } from '../core/game-route';
import { isDeclaredContentSurface } from '../shared/surface-authorization';
import {
	parseProfilesWorkerRequest,
	PROFILES_IMPORT,
	PROFILES_MUTATION,
	PROFILES_READ,
} from '../shared/profiles-worker-protocol';

const COLORED_ICON = {
	16: 'icons/icon-16.png',
	32: 'icons/icon-32.png',
	48: 'icons/icon-48.png',
	128: 'icons/icon-128.png',
};

// Disabled icons are only used by the worker, so they are bundled as hashed
// assets rather than exposed to web pages through web_accessible_resources.
const DISABLED_ICON = {
	16: disabledIcon16,
	32: disabledIcon32,
	48: disabledIcon48,
	128: disabledIcon128,
};

// Sole durable authority owner. Reads share its tail with mutations/imports so
// initialization repair/recovery cannot overwrite a newer committed mutation.
const profilesMutationOwner = new ProfilesMutationOwner();
let observedActionAuthority: ProfilesState | null = null;

async function setActionIcon(enabled: boolean): Promise<void> {
	await chrome.action.setIcon({ path: enabled ? COLORED_ICON : DISABLED_ICON });
	await chrome.action.setTitle({ title: enabled ? 'padmonk — ON' : 'padmonk — OFF' });
}

async function updateActionIconFromStorage(): Promise<void> {
	try {
		const state = await profilesMutationOwner.readAuthority();
		if (!isAuthorityAdvance(observedActionAuthority, state)) return;
		observedActionAuthority = state;
		await setActionIcon(state.globals.enabled);
	} catch (error) {
		console.error('padmonk: action icon update failed:', error);
	}
}

async function updateActionIcon(enabled: boolean): Promise<void> {
	try {
		await setActionIcon(enabled);
	} catch (error) {
		console.error('padmonk: action icon update failed:', error);
	}
}

void updateActionIconFromStorage();

// --- What's-new gating -----------------------------------------------------
// Built path of the programmatically-opened what's-new page. crxjs emits the
// rollup HTML input at dist/src/whatsnew/index.html (verified post-build), so
// the runtime URL mirrors the source layout.
const WHATS_NEW_PATH = 'src/whatsnew/index.html';
const LAST_WHATS_NEW_KEY = 'lastWhatsNewVersion';

/**
 * A bump is "meaningful" when MAJOR or MINOR changes (patch-only → false).
 * Defensive: a missing/garbage previous version is treated as meaningful so we
 * never silently swallow a first real update after a broken record.
 */
function isMeaningful(prev: string | undefined, current: string): boolean {
	const parse = (v: string | undefined): [number, number] | null => {
		if (typeof v !== 'string') return null;
		const parts = v.split('.');
		// Empty or trailing-dot segments ('', '1.') are malformed: fail open.
		if (parts.some((part) => part.trim() === '')) return null;
		const major = Number(parts[0]);
		const minor = Number(parts[1] ?? 0);
		if (!Number.isFinite(major) || !Number.isFinite(minor)) return null;
		return [major, minor];
	};
	const p = parse(prev);
	const c = parse(current);
	// Garbage on either side → treat as meaningful (fail open).
	if (!p || !c) return true;
	return p[0] !== c[0] || p[1] !== c[1];
}

// onInstalled: keep the existing install-time wiring (toolbar icon) AND gate
// the what's-new tab. A fresh install only SEEDS
// lastWhatsNewVersion (no tab). A meaningful update opens the page once per
// version. chrome.tabs.create works for extension pages WITHOUT the `tabs`
// permission, so no manifest change. lastWhatsNewVersion is a standalone
// chrome.storage.local key, intentionally separate from the profiles store.
chrome.runtime.onInstalled.addListener(({ reason, previousVersion }) => {
	chrome.runtime.setUninstallURL('https://reviews.esskayesss.dev/uninstall/padmonk');
	void updateActionIconFromStorage();
	void (async () => {
		try {
			const current = chrome.runtime.getManifest().version;
			if (reason === 'install') {
				await chrome.storage.local.set({ [LAST_WHATS_NEW_KEY]: current });
				return;
			}
			if (reason === 'update') {
				const stored = await chrome.storage.local.get(LAST_WHATS_NEW_KEY);
				const last = stored?.[LAST_WHATS_NEW_KEY];
				if (isMeaningful(previousVersion, current) && current !== last) {
					await chrome.tabs.create({ url: chrome.runtime.getURL(WHATS_NEW_PATH) });
					await chrome.storage.local.set({ [LAST_WHATS_NEW_KEY]: current });
				}
			}
		} catch {
			/* chrome.* unavailable / storage failure — skip what's-new gating */
		}
	})();
});

chrome.runtime.onStartup.addListener(() => {
	void updateActionIconFromStorage();
});

onProfilesChanged((state, info) => {
	// A storage wipe/reseed restarts revisions: adopt it unconditionally.
	if (!info.reset && !isAuthorityAdvance(observedActionAuthority, state)) return;
	observedActionAuthority = state;
	void updateActionIcon(state.globals.enabled);
});

function isExtensionDocumentSender(
	sender: chrome.runtime.MessageSender,
	path: 'src/options/index.html' | 'src/popup/index.html' | 'src/whatsnew/index.html',
): boolean {
	if (sender.id !== chrome.runtime.id || typeof sender.url !== 'string') return false;
	try {
		const expected = new URL(chrome.runtime.getURL(path));
		const actual = new URL(sender.url);
		if (
			actual.origin !== expected.origin ||
			actual.protocol !== expected.protocol ||
			actual.host !== expected.host ||
			actual.pathname !== expected.pathname
		)
			return false;
		return sender.tab ? sender.frameId === 0 : sender.frameId === undefined || sender.frameId === 0;
	} catch {
		return false;
	}
}

/** Import may only originate from this extension's top-level Options document. */
function isOptionsImportSender(sender: chrome.runtime.MessageSender): boolean {
	return isExtensionDocumentSender(sender, 'src/options/index.html');
}

/** Worker authority reads are available only to known extension pages or matched content. */
function isProfilesReadSender(
	sender: chrome.runtime.MessageSender,
	contentContext: ContentBridgeContext | null,
): boolean {
	return (
		contentContext !== null ||
		isExtensionDocumentSender(sender, 'src/options/index.html') ||
		isExtensionDocumentSender(sender, 'src/popup/index.html') ||
		isExtensionDocumentSender(sender, 'src/whatsnew/index.html')
	);
}

interface ContentBridgeContext {
	productId: string | null;
	surface: ReturnType<typeof detectGameSurface>;
}

function parseUrl(raw: unknown): URL | null {
	if (typeof raw !== 'string') return null;
	try {
		return new URL(raw);
	} catch {
		return null;
	}
}

/** Content scripts on declared Xbox/tester surfaces may relay in every matched frame. */
function contentBridgeContext(sender: chrome.runtime.MessageSender): ContentBridgeContext | null {
	if (sender.id !== chrome.runtime.id || !sender.tab || typeof sender.url !== 'string') return null;
	try {
		const frameUrl = new URL(sender.url);
		if (!isDeclaredContentSurface(frameUrl)) return null;

		// Xbox navigates /play → /play/launch/... without replacing the document.
		// MessageSender.url can therefore retain the original document URL while the
		// top tab URL reflects the live SPA route used by bridge location.pathname.
		// Only frame 0 may borrow that top-level URL; child frames keep their own.
		// At document_start, sender.tab.url may still hold the previous pre-commit
		// URL (e.g. chrome://newtab/, login.live.com, or www.xbox.com → play.xbox.com);
		// only a committed same-origin SPA exit away from every declared surface has
		// no content context.
		let contextUrl = frameUrl;
		if ((sender.frameId ?? 0) === 0 && typeof sender.tab.url === 'string') {
			const tabUrl = parseUrl(sender.tab.url);
			if (tabUrl) {
				if (isDeclaredContentSurface(tabUrl)) {
					contextUrl = tabUrl;
				} else {
					const pendingUrl = parseUrl(sender.tab.pendingUrl);
					const loadingIntoDeclaredSurface =
						pendingUrl !== null
							? isDeclaredContentSurface(pendingUrl)
							: sender.tab.status === 'loading';
					if (tabUrl.origin === frameUrl.origin && !loadingIntoDeclaredSurface) return null;
				}
			}
		}
		return {
			productId: gameRefFromPath(contextUrl.pathname)?.productId ?? null,
			surface: detectGameSurface(contextUrl.href),
		};
	} catch {
		return null;
	}
}

/** Content bridge gets only commands it needs; worker revalidates every payload. */
function isRemoveSeenGameCommand(
	command: unknown,
): command is { type: 'remove-seen-game'; productId: string } {
	return (
		typeof command === 'object' &&
		command !== null &&
		(command as Record<string, unknown>).type === 'remove-seen-game' &&
		typeof (command as Record<string, unknown>).productId === 'string'
	);
}

const CONTENT_AIM_NUMERIC_KEYS = new Set([
	'sensitivity',
	'verticalScale',
	'smoothing',
	'aimMin',
	'aimCurve',
]);
const CONTENT_AIM_BOOLEAN_KEYS = new Set(['invertY', 'rawMouseInput']);

function isAllowedContentAimPatch(patch: unknown): boolean {
	if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) return false;
	const entries = Object.entries(patch as Record<string, unknown>);
	if (entries.length === 0) return false;
	return entries.every(([key, value]) => {
		if (CONTENT_AIM_NUMERIC_KEYS.has(key))
			return typeof value === 'number' && Number.isFinite(value);
		if (CONTENT_AIM_BOOLEAN_KEYS.has(key)) return typeof value === 'boolean';
		return false;
	});
}

function isAllowedContentMutation(command: unknown, context: ContentBridgeContext): boolean {
	if (typeof command !== 'object' || command === null) return false;
	const raw = command as Record<string, unknown>;
	switch (raw.type) {
		case 'update-globals': {
			const patch = raw.patch;
			return (
				typeof patch === 'object' &&
				patch !== null &&
				Object.keys(patch).length === 1 &&
				Object.hasOwn(patch, 'enabled') &&
				typeof (patch as Record<string, unknown>).enabled === 'boolean'
			);
		}
		case 'update-profile':
			return typeof raw.id === 'string' && raw.id.length > 0 && isAllowedContentAimPatch(raw.patch);
		case 'observe-seen-game':
			return context.productId !== null && raw.productId === context.productId;
		case 'set-game-default':
			return context.productId !== null && raw.productId === context.productId;
		case 'set-global-default':
			return context.productId === null;
		default:
			return false;
	}
}

const CATALOG_REFRESH_TTL_MS = 24 * 60 * 60 * 1000;
const catalogCheckedAt = new Map<string, number>();

function isLiveExtensionRuntime(): boolean {
	return typeof chrome !== 'undefined' && /^[a-p]{32}$/.test(chrome.runtime?.id ?? '');
}

async function maybeEnrichSeenGame(
	productId: string,
	existing: SeenGame | undefined,
	locale?: string,
	wasStale = false,
): Promise<void> {
	if (!isLiveExtensionRuntime()) return;
	const now = Date.now();
	const lastChecked = catalogCheckedAt.get(productId) ?? 0;
	const hasPosterAndName = Boolean(existing?.name.trim()) && existing?.imageKind === 'poster';
	// Skip when passive DOM capture already supplied a fresh name + poster.
	if (hasPosterAndName && !wasStale) return;
	if (hasPosterAndName && now - lastChecked < CATALOG_REFRESH_TTL_MS) return;
	if (!hasPosterAndName && now - lastChecked < 60_000) return;

	catalogCheckedAt.set(productId, now);
	const entries = await fetchDisplayCatalogMetadata([productId], {
		locale: locale ?? existing?.locale,
	});
	const entry = entries.get(productId);
	if (!entry) return;

	const observation: SeenGameObservation = { touchLastSeen: false };
	let changed = false;
	if (entry.name && entry.name !== existing?.name) {
		observation.name = entry.name;
		changed = true;
	}
	if (
		entry.imageUrl &&
		entry.imageUrl !== existing?.imageUrl &&
		imageKindRank(entry.imageKind) >= imageKindRank(existing?.imageKind)
	) {
		observation.imageUrl = entry.imageUrl;
		observation.imageKind = entry.imageKind;
		changed = true;
	}
	if (!changed) return;
	try {
		await profilesMutationOwner.mutate({
			type: 'observe-seen-game',
			productId,
			observation,
		});
	} catch {
		/* best-effort background enrichment */
	}
}

async function openOptionsTab(): Promise<void> {
	const url = chrome.runtime.getURL('src/options/index.html');
	try {
		if (typeof chrome.tabs?.create === 'function') {
			await chrome.tabs.create({ url, active: true });
			return;
		}
	} catch {
		/* Fall back to runtime.openOptionsPage if tabs.create fails. */
	}
	await chrome.runtime.openOptionsPage();
}

// Content-bridge relays are accepted from every manifest-matched frame. Options/
// popup retain their own extension-document mutation path. Worker context and
// narrow command validation stay independent of page-world message input.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
	const contentContext = contentBridgeContext(sender);
	if (msg?.__padmonk === 'open-options') {
		if (!contentContext) {
			sendResponse({ ok: false, error: 'Unauthorized content bridge sender' });
			return true;
		}
		void openOptionsTab().then(
			() => sendResponse({ ok: true }),
			(error: unknown) =>
				sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
		);
		return true;
	}
	const request = parseProfilesWorkerRequest(msg);
	if (!request) return;
	switch (request.__padmonk) {
		case PROFILES_READ:
			if (!isProfilesReadSender(sender, contentContext)) {
				sendResponse({ ok: false, error: 'Unauthorized profiles read' });
				return true;
			}
			void profilesMutationOwner.readAuthority().then(
				(state) => sendResponse({ ok: true, state }),
				(error: unknown) =>
					sendResponse({
						ok: false,
						error: error instanceof Error ? error.message : String(error),
					}),
			);
			return true;
		case PROFILES_MUTATION: {
			const optionsOnly =
				isRemoveSeenGameCommand(request.command) ||
				(typeof request.command === 'object' &&
					request.command !== null &&
					(request.command as Record<string, unknown>).type === 'clear-all-game-defaults');
			const optionsSender = isExtensionDocumentSender(sender, 'src/options/index.html');
			const extensionSender =
				optionsSender ||
				(!optionsOnly && isExtensionDocumentSender(sender, 'src/popup/index.html'));
			if (
				(!contentContext && !extensionSender) ||
				(contentContext && !isAllowedContentMutation(request.command, contentContext))
			) {
				sendResponse({ ok: false, error: 'Unauthorized profiles mutation' });
				return true;
			}
			const observeCmd =
				typeof request.command === 'object' &&
				request.command !== null &&
				(request.command as Record<string, unknown>).type === 'observe-seen-game'
					? (request.command as { productId?: unknown; observation?: { locale?: unknown } })
					: null;
			const previousLastSeenPromise =
				observeCmd && typeof observeCmd.productId === 'string'
					? profilesMutationOwner
							.readAuthority()
							.then((s) => s.seenGames[observeCmd.productId as string]?.lastSeen ?? 0)
							.catch(() => 0)
					: null;
			void profilesMutationOwner.mutate(request.command).then(async (result) => {
				sendResponse(result);
				if (result.ok && observeCmd && typeof observeCmd.productId === 'string') {
					const previousLastSeen = previousLastSeenPromise ? await previousLastSeenPromise : 0;
					const wasStale =
						previousLastSeen > 0 && Date.now() - previousLastSeen >= CATALOG_REFRESH_TTL_MS;
					void maybeEnrichSeenGame(
						observeCmd.productId,
						result.state.seenGames[observeCmd.productId],
						typeof observeCmd.observation?.locale === 'string'
							? observeCmd.observation.locale
							: undefined,
						wasStale,
					);
				}
			});
			return true;
		}
		case PROFILES_IMPORT:
			if (!isOptionsImportSender(sender)) {
				sendResponse({ ok: false, error: 'Unauthorized profiles import' });
				return true;
			}
			void profilesMutationOwner.importValidated(request.state).then(sendResponse);
			return true;
	}
});
