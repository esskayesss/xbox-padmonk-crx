// padmonk bridge — ISOLATED content-script world (trusted extension context).
//
// Owns everything privileged on a matched page:
//   - worker-owned profiles authority (one read, then storage broadcasts and
//     state-returning mutation replies),
//   - this document's explicit profile pick, kept IN MEMORY (document-scoped;
//     survives SPA navigation within the same game, never a reload),
//   - the Shadow DOM UI (HUD, binds overlay, toast) in the top frame,
//   - trusted toggle/help/Escape shortcuts (page scripts cannot forge them),
//   - passive game metadata capture, diagnostics, and Popup tab-state replies,
//   - teardown on extension reload/invalidation (UI, listeners, and MAIN).
// MAIN (inject.ts) only receives resolved runtime config and reports read-only
// status; nothing it posts can mutate durable state.

import { comboLabel } from '../core/combos';
import { normalizeConfig } from '../core/config';
import { resolveUnlockCombo } from '../core/fields';
import { resolvePlayPreviewLocale } from '../core/game-locale';
import {
	detectGameSurface,
	gameContextFromUrl,
	gameNameFromTitle,
	gameRefFromPath,
	isActiveGamePath,
} from '../core/game-route';
import {
	projectProfileConfig,
	resolveProfileId,
	type ProfilesMutationCommand,
	type ProfilesState,
} from '../core/profiles';
import type { Config } from '../core/types';
import {
	GET_DIAGNOSTICS,
	parseMainDiagnosticsSnapshot,
	sanitizeDiagnosticsPath,
	type MainDiagnosticsSnapshot,
	type TabDiagnosticsSnapshot,
} from '../shared/diagnostics';
import { subscribeKeyboardLayout, supportsKeyboardLock } from '../shared/keyboard-layout';
import { mutateProfiles, readProfilesAuthority } from '../shared/profiles-mutation-client';
import { isAuthorityAdvance, onProfilesChanged } from '../shared/profiles-storage';
import { TAB_STATE, type TabState } from '../shared/tab-state';
import {
	acceptMainChannel,
	parseFromMain,
	wrapToMain,
	type MainStatus,
	type ToMainMessage,
} from './bridge-protocol';
import { GameMetadataCapture } from './game-metadata-capture';
import { decideToggle } from './native-pad';
import { createPageUi, type PageUi } from './page-ui';
import { handleOverlayEscape, installShortcuts } from './shortcuts';
import { watchSpaNavigation } from './spa-nav';

const isTopFrame = ((): boolean => {
	try {
		return window.top === window;
	} catch {
		return false;
	}
})();

const canLockEscape = supportsKeyboardLock();
const effectiveUnlockCombo = (cfg: Config) => resolveUnlockCombo(cfg.unlockCombo, canLockEscape);

// --- Document state ------------------------------------------------------------
let pstate: ProfilesState | null = null;
let productId: string | null = null;
let slug: string | null = null;
let activeProfileId = '';
/** Explicit overlay pick, honored only while the same game stays loaded. */
let explicitPick: { profileId: string; productId: string | null } | null = null;
let mainStatus: MainStatus | null = null;
let mainChannel: string | null = null;
let overlayOpen = false;
let layoutMap: ReadonlyMap<string, string> | undefined;
let toast: { id: number; profileName: string; gameName: string } | null = null;
let toastSeq = 0;
let tornDown = false;
const cleanups: Array<() => void> = [];

function isInvalidated(error?: unknown): boolean {
	try {
		if (!chrome.runtime?.id) return true;
	} catch {
		return true;
	}
	return error instanceof Error && /Extension context invalidated/i.test(error.message);
}

function postToMain(message: ToMainMessage): void {
	window.postMessage(wrapToMain(message), '*');
}

/**
 * Latest optimistic `enabled` intent (F8 / Enable anyway) whose own commit has
 * not settled yet. While set, it overlays every adopted authority so an older
 * in-flight reply cannot flicker MAIN back on rapid double toggles.
 */
let enabledIntent: { seq: number; enabled: boolean } | null = null;
let enabledIntentSeq = 0;

function withIntent(state: ProfilesState): ProfilesState {
	return enabledIntent && state.globals.enabled !== enabledIntent.enabled
		? { ...state, globals: { ...state.globals, enabled: enabledIntent.enabled } }
		: state;
}

/** Adopt newer authority; `force` accepts an explicit storage reset or a rollback re-read. */
function adopt(next: ProfilesState, force = false): boolean {
	if (!force && !isAuthorityAdvance(pstate, next)) return false;
	pstate = withIntent(next);
	return true;
}

/** Re-read worker authority and republish so optimistic MAIN state rolls back. */
async function rollback(): Promise<void> {
	try {
		adopt(await readProfilesAuthority(), true);
		resolve(false);
	} catch (error) {
		if (isInvalidated(error)) teardown();
		else console.error('padmonk: bridge authority re-read failed:', error);
	}
}

function currentConfig(): Config {
	return pstate ? projectProfileConfig(pstate, activeProfileId) : normalizeConfig(undefined);
}

// --- UI ------------------------------------------------------------------------
const ui: PageUi | null = isTopFrame
	? createPageUi({
			onCloseOverlay: () => setOverlay(false),
			onEnableAnyway: () => void enableAnyway(),
			onConfigure: openOptions,
			onSelectProfile: (id) => selectProfile(id),
			onSaveAsDefault: () => void saveAsDefault(),
		})
	: null;

function render(): void {
	if (!ui || !pstate) return;
	const game = productId ? pstate.seenGames[productId] : undefined;
	const gameDefault = productId ? pstate.gameDefaults[productId] : undefined;
	ui.update({
		config: currentConfig(),
		status: mainStatus,
		overlayOpen,
		inGame: isActiveGamePath(location.pathname),
		layoutMap,
		profiles: pstate.profiles.map((p) => ({ id: p.id, name: p.name })),
		activeProfileId,
		gameName: game?.name || null,
		gameImageUrl: game?.imageUrl ?? '',
		contextDefaultProfileId: gameDefault ?? pstate.globalDefaultProfileId,
		contextScope: gameDefault ? 'game' : 'global',
		toast,
	});
}

/** Push resolved runtime config to MAIN and refresh the UI. */
function publish(enableAnyway = false): void {
	if (!pstate || tornDown) return;
	const cfg = currentConfig();
	postToMain({
		kind: 'config',
		config: { ...cfg, unlockCombo: effectiveUnlockCombo(cfg), profileId: activeProfileId },
		enableAnyway,
	});
	render();
}

function setOverlay(open: boolean): void {
	if (!isTopFrame || overlayOpen === open) return;
	overlayOpen = open;
	postToMain({ kind: 'overlay', open });
	render();
}

// --- Resolution ------------------------------------------------------------------
/** Resolve this document's profile for the live route (synchronous, no IPC). */
function resolve(isNavigation: boolean): void {
	if (!pstate || tornDown) return;
	const ref = gameRefFromPath(location.pathname);
	const nextProductId = ref?.productId ?? null;
	const enteredNewGame = isNavigation && nextProductId !== null && nextProductId !== productId;
	productId = nextProductId;
	slug = ref?.slug ?? null;
	const override =
		explicitPick && explicitPick.productId === productId ? explicitPick.profileId : null;
	if (explicitPick && !override) explicitPick = null;
	activeProfileId = resolveProfileId(pstate, productId, override);
	syncMetadataCapture();
	publish();

	if (enteredNewGame && productId && pstate.gameDefaults[productId] === activeProfileId) {
		const profileName = pstate.profiles.find((p) => p.id === activeProfileId)?.name ?? '';
		const gameName = pstate.seenGames[productId]?.name || gameNameFromTitle('', slug ?? '');
		toast = { id: ++toastSeq, profileName, gameName };
		render();
	}
}

let initRetry: ReturnType<typeof setTimeout> | null = null;
async function initialize(): Promise<void> {
	try {
		adopt(await readProfilesAuthority());
		resolve(false);
	} catch (error) {
		if (isInvalidated(error)) return teardown();
		console.error('padmonk: bridge initialization failed:', error);
		if (!tornDown) initRetry = setTimeout(() => void initialize(), 1000);
	}
}

/** Send one narrow durable mutation and adopt the committed authority it returns. */
async function mutate(command: ProfilesMutationCommand): Promise<boolean> {
	try {
		const response = await mutateProfiles(command);
		if (!response.ok) {
			console.error('padmonk: bridge profiles mutation failed:', response.error);
			await rollback();
			return false;
		}
		if (adopt(response.state)) resolve(false);
		return true;
	} catch (error) {
		if (isInvalidated(error)) {
			teardown();
			return false;
		}
		// e.g. the worker restarted mid-request: roll optimistic state back.
		console.error('padmonk: bridge profiles mutation failed:', error);
		await rollback();
		return false;
	}
}

// --- Trusted actions -------------------------------------------------------------
async function setDurableEnabled(enabled: boolean, enableAnyway: boolean): Promise<void> {
	if (!pstate) return;
	// Optimistic: MAIN reacts on this keypress/click; the worker commit follows.
	const intent = { seq: ++enabledIntentSeq, enabled };
	enabledIntent = intent;
	pstate = withIntent(pstate);
	publish(enableAnyway);
	const committed = await mutate({ type: 'update-globals', patch: { enabled } });
	if (enabledIntent !== intent) return; // a newer toggle owns the outcome
	enabledIntent = null;
	if (!committed) await rollback();
}

async function toggle(): Promise<void> {
	if (!pstate) return;
	const decision = decideToggle(pstate.globals.enabled, {
		inNativeEpoch: mainStatus?.inNativeEpoch ?? false,
		autoSuppressed: mainStatus?.nativeSuppressed ?? false,
	});
	if (decision.persistEnabled === null) publish(decision.enableAnyway);
	else await setDurableEnabled(decision.persistEnabled, decision.enableAnyway);
}

async function enableAnyway(): Promise<void> {
	if (!pstate) return;
	if (pstate.globals.enabled) publish(true);
	else await setDurableEnabled(true, true);
}

function selectProfile(profileId: string): void {
	if (!pstate || !pstate.profiles.some((p) => p.id === profileId)) return;
	explicitPick = { profileId, productId };
	resolve(false);
}

async function saveAsDefault(): Promise<void> {
	if (!pstate || !pstate.profiles.some((p) => p.id === activeProfileId)) return;
	await mutate(
		productId
			? { type: 'set-game-default', productId, profileId: activeProfileId }
			: { type: 'set-global-default', profileId: activeProfileId },
	);
}

function openOptions(): void {
	try {
		void chrome.runtime
			.sendMessage({ __padmonk: 'open-options' })
			.then((response: unknown) => {
				if (
					response &&
					typeof response === 'object' &&
					(response as { ok?: unknown }).ok === false
				) {
					console.error(
						'padmonk: open-options failed:',
						(response as { error?: unknown }).error ?? 'unknown error',
					);
					return;
				}
				setOverlay(false);
			})
			.catch((error: unknown) => {
				if (isInvalidated(error)) teardown();
			});
	} catch (error) {
		if (isInvalidated(error)) teardown();
	}
}

// --- Passive metadata capture (top frame) ----------------------------------------
const metadataCapture = new GameMetadataCapture({
	document,
	read: async (id) => {
		if (!pstate) adopt(await readProfilesAuthority());
		return pstate?.seenGames[id];
	},
	commit: (id, observation) => mutate({ type: 'observe-seen-game', productId: id, observation }),
	isRouteLive: (route) =>
		location.pathname === route.pathname &&
		(gameRefFromPath(location.pathname)?.productId ?? null) === route.productId,
});

function syncMetadataCapture(): void {
	const surface = detectGameSurface(location.href);
	if (!isTopFrame || !productId || !surface) {
		metadataCapture.cancel();
		return;
	}
	const ctx = gameContextFromUrl(location.href);
	const pathLocale = ctx?.productId === productId ? ctx.locale : undefined;
	metadataCapture.enter({
		pathname: location.pathname,
		productId,
		surface,
		slug: ctx?.productId === productId ? (ctx.slug ?? '') : '',
		locale:
			surface === 'play-preview'
				? resolvePlayPreviewLocale(pathLocale, document.documentElement?.lang, navigator.language)
				: pathLocale,
	});
}

// --- MAIN channel (read-only status + diagnostics replies) ------------------------
const pendingDiagnostics = new Map<string, (snapshot: MainDiagnosticsSnapshot | null) => void>();

const onWindowMessage = (event: MessageEvent): void => {
	if (event.source !== window || tornDown) return;
	const message = parseFromMain(event.data);
	if (!message) return;
	switch (message.kind) {
		case 'ready':
			// The first channel wins for this document: a page script replaying or
			// forging `ready` must never redirect the established MAIN channel.
			if (!acceptMainChannel(mainChannel, message.channel)) return;
			mainChannel = message.channel;
			publish();
			if (overlayOpen) postToMain({ kind: 'overlay', open: true });
			return;
		case 'status':
			if (!acceptMainChannel(mainChannel, message.channel)) return;
			mainChannel = message.channel;
			mainStatus = message.status;
			render();
			return;
		case 'diagnostics': {
			if (message.channel !== mainChannel) return;
			// Malformed (possibly forged) replies never settle a request early;
			// the timeout reports null if no valid snapshot arrives.
			const snapshot = parseMainDiagnosticsSnapshot(message.snapshot);
			if (snapshot) pendingDiagnostics.get(message.requestId)?.(snapshot);
			return;
		}
	}
};
window.addEventListener('message', onWindowMessage);
cleanups.push(() => window.removeEventListener('message', onWindowMessage));

let diagnosticsSeq = 0;
function requestMainDiagnostics(timeoutMs = 500): Promise<MainDiagnosticsSnapshot | null> {
	return new Promise((resolveSnapshot) => {
		const requestId = `diag-${Date.now()}-${++diagnosticsSeq}`;
		const timer = setTimeout(() => finish(null), timeoutMs);
		function finish(snapshot: MainDiagnosticsSnapshot | null): void {
			clearTimeout(timer);
			pendingDiagnostics.delete(requestId);
			resolveSnapshot(snapshot);
		}
		pendingDiagnostics.set(requestId, finish);
		postToMain({ kind: 'get-diagnostics', requestId });
	});
}

function tabDiagnostics(main: MainDiagnosticsSnapshot | null): TabDiagnosticsSnapshot {
	const config = currentConfig();
	let extensionVersion = 'unknown';
	try {
		extensionVersion = chrome.runtime?.getManifest?.().version ?? 'unknown';
	} catch {
		/* keep unknown */
	}
	const { host, pathname } = sanitizeDiagnosticsPath({
		host: location.host,
		pathname: location.pathname,
	});
	return {
		matchedTab: true,
		extensionVersion,
		host,
		pathname,
		productId,
		activeProfileName:
			pstate?.profiles.find((p) => p.id === activeProfileId)?.name ??
			pstate?.profiles[0]?.name ??
			'Default',
		durableEnabled: config.enabled,
		showHud: config.showHud,
		lockPointerOnClick: config.lockPointerOnClick,
		locale: config.locale,
		toggleCombo: comboLabel(config.toggleCombo, 'en'),
		helpCombo: comboLabel(config.helpCombo, 'en'),
		unlockCombo: comboLabel(resolveUnlockCombo(config.unlockCombo, supportsKeyboardLock()), 'en'),
		main,
	};
}

// Popup requests (chrome.tabs.sendMessage with frameId 0 reaches the top frame only).
const onRuntimeMessage = (
	message: unknown,
	sender: chrome.runtime.MessageSender,
	sendResponse: (response?: unknown) => void,
): boolean | void => {
	const kind = (message as { __padmonk?: unknown } | null)?.__padmonk;
	if (tornDown || sender.id !== chrome.runtime?.id) return;
	if (kind === TAB_STATE) {
		const state: TabState = { productId, slug, activeProfileId: activeProfileId || null };
		sendResponse(state);
		return;
	}
	if (kind === GET_DIAGNOSTICS) {
		void requestMainDiagnostics().then((main) => sendResponse(tabDiagnostics(main)));
		return true;
	}
};
try {
	chrome.runtime.onMessage.addListener(onRuntimeMessage);
	cleanups.push(() => chrome.runtime.onMessage.removeListener(onRuntimeMessage));
} catch {
	/* chrome.runtime unavailable */
}

// --- Wiring --------------------------------------------------------------------------
let syncingAuthority = false;
async function syncAuthority(): Promise<void> {
	if (tornDown || syncingAuthority || !pstate) return;
	syncingAuthority = true;
	try {
		const next = await readProfilesAuthority();
		const prevRevision = pstate?.revision ?? -1;
		if (adopt(next) && next.revision > prevRevision) resolve(false);
	} catch (error) {
		if (isInvalidated(error)) teardown();
	} finally {
		syncingAuthority = false;
	}
}
const onVisibilitySync = (): void => {
	if (document.visibilityState === 'visible') void syncAuthority();
};
const onFocusSync = (): void => {
	void syncAuthority();
};
document.addEventListener('visibilitychange', onVisibilitySync);
window.addEventListener('focus', onFocusSync);
cleanups.push(() => {
	document.removeEventListener('visibilitychange', onVisibilitySync);
	window.removeEventListener('focus', onFocusSync);
});

cleanups.push(
	installShortcuts({
		combos: () => {
			if (!pstate) return null;
			const cfg = currentConfig();
			return {
				toggleCombo: cfg.toggleCombo,
				helpCombo: cfg.helpCombo,
				unlockCombo: effectiveUnlockCombo(cfg),
			};
		},
		onToggle: () => void toggle(),
		onHelp: () => {
			// Child frames have no overlay: let the key through instead of eating it.
			if (!isTopFrame) return false;
			setOverlay(!overlayOpen);
			return true;
		},
		onUnlock: () => {
			if (!mainStatus?.pointerLocked || mainStatus.yieldingToSite) return false;
			postToMain({ kind: 'release-pointer-lock' });
			return true;
		},
		onEscape: () =>
			handleOverlayEscape(
				overlayOpen,
				() => ui?.dismissNested() ?? false,
				() => setOverlay(false),
			),
	}),
);
cleanups.push(watchSpaNavigation(() => resolve(true), { getKey: (t) => t.location.pathname }));
cleanups.push(
	onProfilesChanged((next, info) => {
		// A storage wipe/reseed restarts revisions: adopt it unconditionally.
		if (adopt(next, info.reset)) resolve(false);
	}),
);
if (isTopFrame) {
	cleanups.push(
		subscribeKeyboardLayout((map) => {
			layoutMap = map;
			render();
		}),
	);
}

// Extension reload/uninstall invalidates this world; no event announces it, so
// probe cheaply and tear everything down (including MAIN) once it happens.
const invalidationProbe = setInterval(() => {
	if (isInvalidated()) teardown();
}, 2000);

function teardown(): void {
	if (tornDown) return;
	postToMain({ kind: 'teardown' });
	tornDown = true;
	clearInterval(invalidationProbe);
	if (initRetry !== null) clearTimeout(initRetry);
	metadataCapture.cancel();
	for (const settle of [...pendingDiagnostics.values()]) settle(null);
	for (const cleanup of cleanups.splice(0)) {
		try {
			cleanup();
		} catch {
			/* context may already be gone */
		}
	}
	ui?.destroy();
}

void initialize();
