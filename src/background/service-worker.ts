import type { ProfilesState } from '../core/profiles';
import {
	clearTabProfiles,
	listTrackedTabIds,
	onProfilesChanged,
	onTabProfileChanged,
	setSessionAccessLevel,
} from '../shared/profiles-storage';
import { ProfilesMutationOwner } from './profiles-mutations';
import {
	browserRefreshScheduler,
	chromeRefreshSessionApi,
	chromeRefreshTabsApi,
	GameMetadataRefreshCoordinator,
} from './game-metadata-refresh';
import { gameRefFromPath } from '../content/page-match';
import { detectGameSurface } from '../content/game-metadata';
import { isDeclaredContentSurface } from '../shared/surface-authorization';
import {
	parseRefreshGameMetadataReport,
	parseRefreshGameMetadataRequest,
	REFRESH_GAME_METADATA,
	REFRESH_GAME_METADATA_REPORT,
} from '../shared/game-metadata-refresh-protocol';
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

const DISABLED_ICON = {
	16: 'icons/icon-disabled-16.png',
	32: 'icons/icon-disabled-32.png',
	48: 'icons/icon-disabled-48.png',
	128: 'icons/icon-disabled-128.png',
};

// Sole durable authority owner. Reads share its tail with mutations/imports so
// initialization repair/recovery cannot overwrite a newer committed mutation.
const profilesMutationOwner = new ProfilesMutationOwner();
let observedActionAuthority: ProfilesState | null = null;

// Background metadata refresh: Options-only, productId-only, temporary tabs.
const gameMetadataRefresh = new GameMetadataRefreshCoordinator({
	tabs: chromeRefreshTabsApi(),
	session: chromeRefreshSessionApi(),
	scheduler: browserRefreshScheduler(),
	readSeenGame: async (productId) => {
		const state = await profilesMutationOwner.readAuthority();
		return state.seenGames[productId];
	},
});
// Gate Options refreshes until stale-marker snapshot cleanup completes. A failed
// snapshot is not safe to treat as clean: reject this request, clear gate, retry next.
let refreshStartupReady: Promise<void> | null = null;
function ensureRefreshStartupReady(): Promise<void> {
	if (refreshStartupReady) return refreshStartupReady;
	refreshStartupReady = gameMetadataRefresh.cleanupStaleMarkers().catch((error: unknown) => {
		refreshStartupReady = null;
		throw error;
	});
	return refreshStartupReady;
}
void ensureRefreshStartupReady().catch((error: unknown) => {
	console.warn('padmonk: refresh marker cleanup failed:', error);
});

async function setActionIcon(enabled: boolean): Promise<void> {
	await chrome.action.setIcon({ path: enabled ? COLORED_ICON : DISABLED_ICON });
	await chrome.action.setTitle({ title: enabled ? 'padmonk — ON' : 'padmonk — OFF' });
}

async function updateActionIconFromStorage(): Promise<void> {
	try {
		const state = await profilesMutationOwner.readAuthority();
		if (observedActionAuthority && state.revision < observedActionAuthority.revision) return;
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

const knownTabIds = new Set<number>();
let knownTabsSeeded = false;
let knownTabsSeedPromise: Promise<void> | null = null;

function ensureKnownTabsSeeded(): Promise<void> {
	if (knownTabsSeeded) return Promise.resolve();
	if (knownTabsSeedPromise) return knownTabsSeedPromise;
	knownTabsSeedPromise = listTrackedTabIds()
		.then((ids) => {
			for (const id of ids) knownTabIds.add(id);
			knownTabsSeeded = true;
		})
		.catch((error: unknown) => {
			knownTabsSeedPromise = null;
			throw error;
		});
	return knownTabsSeedPromise;
}

async function clearTabProfileSafely(tabId: number): Promise<void> {
	try {
		if (!knownTabIds.has(tabId)) {
			if (knownTabsSeeded) return;
			await ensureKnownTabsSeeded();
			if (!knownTabIds.has(tabId)) return;
		}
		await clearTabProfiles(tabId);
		knownTabIds.delete(tabId);
	} catch (error) {
		// Tab removal also fires while Chrome tears down storage during browser shutdown.
		if (error instanceof Error && error.message.includes('The browser is shutting down.')) return;
		console.error('padmonk: tab profile cleanup failed:', error);
	}
}

// Worker lifecycle owns bounded access-level retries. Storage helper rejects
// invocation failure; catches here prevent unhandled rejections on worker boot.
const SESSION_ACCESS_RETRY_MS = 250;
const SESSION_ACCESS_ATTEMPTS = 3;
function configureSessionAccessLevel(attempt = 1): Promise<void> {
	return setSessionAccessLevel().catch((error: unknown) => {
		console.warn(`padmonk: setSessionAccessLevel failed (attempt ${attempt}):`, error);
		if (attempt < SESSION_ACCESS_ATTEMPTS) {
			setTimeout(() => {
				void configureSessionAccessLevel(attempt + 1);
			}, SESSION_ACCESS_RETRY_MS);
		}
	});
}

// Grant content scripts session access, then sync toolbar icon. Repeat on
// lifecycle events because access level may reset across browser updates.
// Awaits the initial attempt (best-effort; never rejects, retries in background).
let sessionAccessReady: Promise<void> = configureSessionAccessLevel();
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

// onInstalled: keep the existing install-time wiring (session access level +
// toolbar icon) AND gate the what's-new tab. A fresh install only SEEDS
// lastWhatsNewVersion (no tab). A meaningful update opens the page once per
// version. chrome.tabs.create works for extension pages WITHOUT the `tabs`
// permission, so no manifest change. lastWhatsNewVersion is a standalone
// chrome.storage.local key, intentionally separate from the profiles store.
chrome.runtime.onInstalled.addListener(({ reason, previousVersion }) => {
	chrome.runtime.setUninstallURL('https://reviews.esskayesss.dev/uninstall/padmonk');
	sessionAccessReady = configureSessionAccessLevel();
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
	sessionAccessReady = configureSessionAccessLevel();
	void updateActionIconFromStorage();
});

onProfilesChanged((state) => {
	if (observedActionAuthority && state.revision < observedActionAuthority.revision) return;
	observedActionAuthority = state;
	void updateActionIcon(state.globals.enabled);
});

onTabProfileChanged((tabId, _frameId, tab) => {
	if (tab !== null) knownTabIds.add(tabId);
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
		return sender.tab ? sender.frameId === 0 : sender.frameId === undefined;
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
		let contextUrl = frameUrl;
		if ((sender.frameId ?? 0) === 0 && typeof sender.tab.url === 'string') {
			try {
				const tabUrl = new URL(sender.tab.url);
				if (isDeclaredContentSurface(tabUrl)) contextUrl = tabUrl;
			} catch {
				// Keep the already-validated frame URL when tab metadata is malformed.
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
		void chrome.runtime.openOptionsPage();
		return;
	}
	if (msg?.__padmonk === 'whoami') {
		const tabId = contentContext ? (sender.tab?.id ?? null) : null;
		const frameId = contentContext ? (sender.frameId ?? 0) : null;
		if (tabId !== null) knownTabIds.add(tabId);
		// Top frame of an active refresh job gets narrow context; child frames get none.
		void (async (): Promise<void> => {
			await sessionAccessReady;
			const refresh =
				tabId != null && frameId === 0
					? await gameMetadataRefresh.getWhoamiContext(tabId, frameId)
					: undefined;
			sendResponse({ tabId, frameId, ...(refresh ? { refresh } : {}) });
		})();
		return true;
	}
	if (msg?.__padmonk === REFRESH_GAME_METADATA) {
		// Options top-level only. productId is the only accepted field.
		if (!isOptionsImportSender(sender)) {
			sendResponse({ status: 'failed', message: 'Unauthorized refresh sender' });
			return true;
		}
		const parsed = parseRefreshGameMetadataRequest(msg);
		if (!parsed) {
			sendResponse({ status: 'failed', message: 'Invalid refresh request' });
			return true;
		}
		void ensureRefreshStartupReady()
			.then(() => gameMetadataRefresh.requestRefresh(parsed.productId))
			.then(
				(result) => sendResponse(result),
				(error: unknown) =>
					sendResponse({
						status: 'failed',
						message: error instanceof Error ? error.message : String(error),
					}),
			);
		return true;
	}
	if (msg?.__padmonk === REFRESH_GAME_METADATA_REPORT) {
		const report = parseRefreshGameMetadataReport(msg);
		if (!report || !contentContext || typeof sender.tab?.id !== 'number') {
			sendResponse({ ok: false });
			return true;
		}
		void gameMetadataRefresh
			.handleReport(report, {
				tabId: sender.tab.id,
				frameId: sender.frameId ?? 0,
				productId: contentContext.productId,
				surface: contentContext.surface,
			})
			.then(
				(accepted) => sendResponse({ ok: accepted }),
				() => sendResponse({ ok: false }),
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
			let removedProductId: string | null = null;
			if (isRemoveSeenGameCommand(request.command)) {
				removedProductId = request.command.productId;
			}
			const optionsOnly =
				removedProductId !== null ||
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
			void profilesMutationOwner.mutate(request.command).then((response) => {
				// Only completed, durable removal may cancel a same-product refresh.
				if (response.ok && removedProductId) gameMetadataRefresh.cancelProduct(removedProductId);
				sendResponse(response);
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

// Clean up a tab's ephemeral profile record when the tab closes. Also settle any
// refresh job that owned the tab. onRemoved + sender.tab.id both work WITHOUT
// the `tabs` permission, so no manifest change.
chrome.tabs.onRemoved.addListener((tabId) => {
	gameMetadataRefresh.handleTabRemoved(tabId);
	void clearTabProfileSafely(tabId);
});
