// padmonk bridge — ISOLATED content-script world.
//
// Only this world has chrome.* APIs. The MAIN-world inject coordinator has NO
// chrome.* access (different JS world), so the bridge is the sole channel that:
//   1. reads worker-owned profiles authority after its serialized init/mutation
//      queue (see shared/profiles-mutation-client.ts),
//   2. resolves per-frame active profile from session state and durable defaults,
//      then projects it to a Config, and
//   3. resolves extension asset URLs via chrome.runtime.getURL and ships them to
//      MAIN through window.postMessage. MAIN cannot compute these URLs itself.
//
import { onProfilesChanged, readTabProfile, writeTabProfile } from '../shared/profiles-storage';
import { projectProfileConfig, resolveProfileId } from '../core/profiles';
import type { ProfilesMutationCommand, ProfilesState } from '../core/profiles';
import { mutateProfiles, readProfilesAuthority } from '../shared/profiles-mutation-client';
import { gameNameFromTitle, gameRefFromPath } from './page-match';
import { detectGameSurface, gameContextFromUrl } from './game-metadata';
import {
	GameMetadataSession,
	metadataSampleMatchesLiveRoute,
	observationChangesMetadata,
	observationFromSample,
	type MetadataSample,
	type MetadataSessionCompleteInfo,
} from './game-metadata-session';
import { imageKindRank } from '../core/game-art';
import { resolvePlayPreviewLocale } from '../core/game-locale';
import type { GameImageKind } from '../core/game-surfaces';
import type { SeenGame } from '../core/profiles';
import {
	REFRESH_GAME_METADATA_REPORT,
	REFRESH_URL_HINT,
	isWhoamiRefreshContext,
	type RefreshChangedField,
	type WhoamiRefreshContext,
} from '../shared/game-metadata-refresh-protocol';
import { SelectionCoordinator } from './selection-coordinator';
import { explicitOverrideForDocument } from './tab-profile-resolution';
import { parseMainBridgeCommand } from './bridge-command';
import { comboLabel } from '../core/combos';
import { normalizeConfig } from '../core/config';
import type { Config } from '../core/types';
import {
	DIAGNOSTICS_SNAPSHOT,
	GET_DIAGNOSTICS,
	parseMainDiagnosticsSnapshot,
	sanitizeDiagnosticsPath,
	type MainDiagnosticsSnapshot,
	type TabDiagnosticsSnapshot,
} from '../shared/diagnostics';

/**
 * Payload posted to MAIN: resolved Config, assets, profile list, and current
 * game/default context. MAIN sends narrow commands back through the
 * page-visible postMessage fallback; bridge validates their exact shape.
 */
interface BridgePayload {
	__padmonk: 'config';
	config: Config | Record<string, never>;
	controllerUrl: string;
	iconUrl: string;
	bindIconBase: string;
	/** All profiles as {id,name} for the overlay dropselect. */
	profiles: { id: string; name: string }[];
	/** The profile id this tab currently resolves to. */
	activeProfileId: string;
	/** The product id of the game in this tab, or null off a game. */
	productId: string | null;
	/** The (localized, label-only) slug of the game in this tab, or null. */
	slug: string | null;
	/** The captured human name for productId from the seen-games registry, or null. */
	gameName: string | null;
	/** Best-effort poster/box-art URL for the current game, or '' when unknown. */
	gameImageUrl: string;
	/** The current default profile id for THIS context (game default or global). */
	contextDefaultProfileId: string;
	/** Whether a per-game default is in effect ('game') or the global one ('global'). */
	contextScope: 'game' | 'global';
}

/** chrome.runtime.getURL with a guard for when chrome.* is unavailable. */
function getURL(path: string): string {
	try {
		return chrome.runtime?.getURL?.(path) ?? '';
	} catch {
		return '';
	}
}

/** Freshly-resolved asset URLs (independent of storage, posted on every payload). */
function assetUrls(): Pick<BridgePayload, 'controllerUrl' | 'iconUrl' | 'bindIconBase'> {
	return {
		controllerUrl: getURL('assets/xbox-controller.svg'),
		iconUrl: getURL('icons/padmonk.png'),
		bindIconBase: getURL('assets/bind-icons/'),
	};
}

// ---------------------------------------------------------------------------
// Per-frame/document resolution state (module-scoped).
// ---------------------------------------------------------------------------
let tabId: number | null = null;
let frameId: number | null = null;
// Must be captured before async whoami. A refresh-hinted document is never
// allowed to fall through to normal metadata observation on classification loss.
const refreshHintedAtDocumentStart = (() => {
	try {
		return new URL(location.href).searchParams.get(REFRESH_URL_HINT) === '1';
	} catch {
		return false;
	}
})();
let refreshClassification: 'not-hinted' | 'pending' | 'confirmed' | 'failed' =
	refreshHintedAtDocumentStart ? 'pending' : 'not-hinted';
// Module lifetime equals this content-script document. SPA navigation retains this
// token; a full reload creates a new token and cannot revive stale explicit picks.
const documentToken = (() => {
	try {
		return crypto.randomUUID();
	} catch {
		return `${Date.now()}-${Math.random()}`;
	}
})();
let pstate: ProfilesState | null = null;
let activeProfileId = '';
let productId: string | null = null;
let slug: string | null = null;

function setProfilesState(next: ProfilesState): void {
	if (pstate && next.revision < pstate.revision) return;
	pstate = next;
}

// Route-scoped metadata session: identity-bound capture with generation cancel.
// lastSeen is touched once per real route entry (pathname+productId), not on
// store-change re-resolves within the same route.
// Background refresh tabs learn context via whoami (top frame only) and never touch lastSeen.
let metadataRouteKey: string | null = null;
let metadataTouchPending = false;
let metadataSession: GameMetadataSession | null = null;
let refreshContext: WhoamiRefreshContext | null = null;
let refreshChangedFields = new Set<RefreshChangedField>();
let refreshHadImage = false;
let refreshBestImageKind: GameImageKind | undefined;
let refreshReportSent = false;

function metadataKey(pathname: string, productId: string): string {
	return `${pathname}\0${productId}`;
}

function resetRefreshTracking(): void {
	refreshChangedFields = new Set();
	refreshHadImage = false;
	refreshBestImageKind = undefined;
	refreshReportSent = false;
}

/** Exact refresh fields changed by authoritative state, not pre-mutation observation. */
function changedFieldsFromAuthority(
	before: SeenGame | undefined,
	after: SeenGame | undefined,
): RefreshChangedField[] {
	if (!before || !after) return [];
	const fields: RefreshChangedField[] = [];
	if (before.name !== after.name) fields.push('name');
	if (before.slug !== after.slug) fields.push('slug');
	// Locale is route/surface provenance. Protocol groups locale under surface.
	if (before.surface !== after.surface || before.locale !== after.locale) fields.push('surface');
	if (before.imageUrl !== after.imageUrl || before.imageKind !== after.imageKind) {
		fields.push('cover');
	}
	return fields;
}

/** Refresh evidence counts only when this sample's image exists in post-write authority. */
function trackRefreshSample(
	observation: ReturnType<typeof observationFromSample>,
	after: SeenGame | undefined,
	changed: readonly RefreshChangedField[],
): void {
	if (!refreshContext) return;
	for (const field of changed) refreshChangedFields.add(field);
	if (
		!observation.imageUrl ||
		after?.imageUrl !== observation.imageUrl ||
		after.imageKind !== observation.imageKind
	) {
		return;
	}
	refreshHadImage = true;
	if (imageKindRank(observation.imageKind) > imageKindRank(refreshBestImageKind)) {
		refreshBestImageKind = observation.imageKind;
	}
}

/** Live location still matches the sample's immutable route stamp. */
function sampleMatchesLiveRoute(sample: MetadataSample): boolean {
	const liveProductId = gameRefFromPath(location.pathname)?.productId ?? null;
	return metadataSampleMatchesLiveRoute(sample, location.pathname, liveProductId);
}

/**
 * True while the sample's generation owns the session, the route key matches,
 * and the live SPA location still equals the sample stamp. Re-checked after
 * every await so a nav mid-storage never commits under a stale product id.
 */
function sampleCommitStillValid(sample: MetadataSample): boolean {
	if (!metadataSession?.isLiveGeneration(sample.generation)) return false;
	if (metadataKey(sample.pathname, sample.productId) !== metadataRouteKey) return false;
	return sampleMatchesLiveRoute(sample);
}

/**
 * Persist one metadata sample. Returns explicit success for session early-complete:
 * - true: durable state already current (no-op) OR mutation + post-read succeeded
 * - false: invalid route, failed mutation, or failed completion (keeps retries + touch)
 */
async function commitMetadataSample(sample: MetadataSample): Promise<boolean> {
	if (!sampleCommitStillValid(sample)) return false;

	const observation = observationFromSample(sample);
	const fresh = await readProfilesAuthority();
	if (!sampleCommitStillValid(sample)) return false;

	const existing = fresh.seenGames[sample.productId];
	// Refresh jobs never update lastSeen — background load is not a real visit.
	const touchLastSeen = refreshContext ? false : metadataTouchPending;
	const metadataChanged = observationChangesMetadata(existing, observation);
	// A refresh may race a Mapping removal. Never recreate an entry it did not own.
	if (refreshContext && !existing) return false;

	// Durable state already current and touch already done → successful no-op.
	if (!touchLastSeen && !metadataChanged) {
		trackRefreshSample(observation, existing, []);
		return true;
	}

	const committed = await mutateDurable({
		type: 'observe-seen-game',
		productId: sample.productId,
		observation: {
			...observation,
			// Worker rechecks this inside its serialized mutation queue, preventing
			// an in-flight refresh from recreating a row removed in Mapping.
			...(refreshContext ? { requireExisting: true } : {}),
			touchLastSeen,
		},
	});
	// Failed mutation keeps touch pending and observer/retries live.
	if (!committed) return false;
	// Read queued authority before tracking: concurrent removal must never become
	// a false "updated" report or recreate its row.
	const after = await readProfilesAuthority();
	const afterGame = after.seenGames[sample.productId];
	if (refreshContext && !afterGame) return false;
	if (!sampleCommitStillValid(sample)) return false;
	// Only clear touch when this sample still owns the current route entry.
	if (touchLastSeen && metadataKey(sample.pathname, sample.productId) === metadataRouteKey) {
		metadataTouchPending = false;
	}

	// Refresh reports are computed from exact before/after authority.
	trackRefreshSample(observation, afterGame, changedFieldsFromAuthority(existing, afterGame));
	setProfilesState(after);
	return true;
}

function sendRefreshCompletionReport(info: MetadataSessionCompleteInfo): void {
	const ctx = refreshContext;
	if (!ctx || refreshReportSent || ctx.productId !== info.productId) return;
	void (async (): Promise<void> => {
		// Completion cannot rely on cached pre-write state: Mapping may remove this
		// entry after final sample. Missing/unknown authority always reports failure.
		let entryExists = false;
		try {
			entryExists = !!(await readProfilesAuthority()).seenGames[ctx.productId];
		} catch {
			entryExists = false;
		}
		if (refreshContext !== ctx || refreshReportSent) return;
		const surface = detectGameSurface(location.href);
		if (!surface) return;
		const payload =
			info.persistenceSucceeded && entryExists
				? {
						__padmonk: REFRESH_GAME_METADATA_REPORT,
						jobId: ctx.jobId,
						productId: ctx.productId,
						// Actual page surface, never marker-claimed attempt surface.
						surface,
						outcome: 'completed' as const,
						changed: [...refreshChangedFields],
						hadImage: refreshHadImage,
						...((refreshBestImageKind ?? info.bestImageKind)
							? { imageKind: refreshBestImageKind ?? info.bestImageKind }
							: {}),
					}
				: {
						__padmonk: REFRESH_GAME_METADATA_REPORT,
						jobId: ctx.jobId,
						productId: ctx.productId,
						surface,
						outcome: 'failed' as const,
					};
		for (const delay of [0, 250, 750]) {
			if (delay) await new Promise<void>((resolve) => setTimeout(resolve, delay));
			if (refreshContext !== ctx || refreshReportSent) return;
			try {
				const response = await chrome.runtime?.sendMessage?.(payload);
				if ((response as { ok?: unknown } | undefined)?.ok === true) {
					refreshReportSent = true;
					return;
				}
			} catch {
				// Keep bounded retry window; coordinator timeout drives fallback.
			}
		}
	})();
}

function ensureMetadataSession(): GameMetadataSession {
	if (metadataSession) return metadataSession;
	metadataSession = new GameMetadataSession({
		document,
		// Pass the commit promise through — session awaits boolean result.
		onSample: (sample) => commitMetadataSample(sample),
		onComplete: (info) => sendRefreshCompletionReport(info),
	});
	return metadataSession;
}

function cancelMetadataSession(): void {
	metadataSession?.cancel();
	metadataRouteKey = null;
	metadataTouchPending = false;
}

function syncMetadataSession(pathname: string, productId: string | null): void {
	// A reserved refresh URL must prove worker ownership before any sample can
	// touch lastSeen or omit requireExisting. Invalid/failed whoami stays closed.
	if (refreshHintedAtDocumentStart && refreshClassification !== 'confirmed') {
		cancelMetadataSession();
		return;
	}
	if (!productId) {
		cancelMetadataSession();
		return;
	}
	const liveProductId = gameRefFromPath(location.pathname)?.productId ?? null;
	// Never combine a stamped product id with a live path that no longer matches.
	if (!metadataSampleMatchesLiveRoute({ pathname, productId }, location.pathname, liveProductId)) {
		cancelMetadataSession();
		return;
	}
	const surface = detectGameSurface(location.href);
	if (!surface) {
		cancelMetadataSession();
		return;
	}
	// Refresh jobs only sample the product they were opened for.
	if (refreshContext && refreshContext.productId !== productId) {
		cancelMetadataSession();
		return;
	}
	const key = metadataKey(pathname, productId);
	// Same-route re-resolve (store change / selection): keep session, no retouch.
	if (key === metadataRouteKey) return;

	metadataRouteKey = key;
	// Real visits touch lastSeen once; background refresh never does.
	metadataTouchPending = refreshContext ? false : true;
	if (refreshContext) resetRefreshTracking();
	const ctx = gameContextFromUrl(location.href);
	// Prefer stamped slug when context still matches the stamp product.
	const slug = ctx?.productId === productId ? (ctx.slug ?? '') : '';
	const pathLocale = ctx?.productId === productId ? ctx.locale : undefined;
	const locale =
		surface === 'play-preview'
			? resolvePlayPreviewLocale(pathLocale, document.documentElement?.lang, navigator.language)
			: pathLocale;
	const session = ensureMetadataSession();
	session.enterRoute({
		pathname,
		productId,
		surface,
		slug,
		locale,
		// Worker allows 15s per attempt; content finishes at 12s so report arrives
		// before coordinator advances this surface.
		...(refreshContext ? { maxDurationMs: 12_000 } : {}),
	});
}

// Serialize resolveAndPost: init, the 1s nav poll, and onProfilesChanged can all
// fire concurrently. Each run reads/writes module-scoped resolution state and
// awaits storage — left unguarded, two runs interleave and tear the TabProfile /
// seen-games writes. Chain them so only one runs at a time (errors swallowed so a
// single failure can't wedge the chain).
let resolveChain: Promise<void> = Promise.resolve();
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let navPollInterval: ReturnType<typeof setInterval> | null = null;
let unsubscribeProfiles: (() => void) | null = null;
let tornDown = false;
const selectionCoordinator = new SelectionCoordinator();
let tabWriteChain: Promise<void> = Promise.resolve();

function isExtensionContextInvalidated(error: unknown): boolean {
	try {
		if (!chrome.runtime?.id) return true;
	} catch {
		return true;
	}
	return error instanceof Error && /Extension context invalidated/i.test(error.message);
}

function teardownOnInvalidation(): void {
	if (tornDown) return;
	tornDown = true;
	if (navPollInterval !== null) {
		clearInterval(navPollInterval);
		navPollInterval = null;
	}
	if (retryTimer !== null) {
		clearTimeout(retryTimer);
		retryTimer = null;
	}
	cancelMetadataSession();
	unsubscribeProfiles?.();
	unsubscribeProfiles = null;
	if (runtimeMessageListener) {
		try {
			chrome.runtime?.onMessage?.removeListener?.(runtimeMessageListener);
		} catch {
			/* ignore */
		}
		runtimeMessageListener = null;
	}
}

/** Serialize session writes so a newer explicit selection always writes last. */
function queueTabWrite(
	tab: number,
	frame: number,
	record: Parameters<typeof writeTabProfile>[2],
): Promise<void> {
	tabWriteChain = tabWriteChain
		.then(() => writeTabProfile(tab, frame, record))
		.catch((error: unknown) => console.error('padmonk: bridge tab profile write failed:', error));
	return tabWriteChain;
}
function scheduleResolve(isNavigation: boolean): Promise<void> {
	if (tornDown) return resolveChain;
	resolveChain = resolveChain
		.then(() =>
			selectionCoordinator.resolveUntilStable((generation) =>
				resolveAndPost(isNavigation, generation),
			),
		)
		.catch((error: unknown) => {
			if (isExtensionContextInvalidated(error)) {
				teardownOnInvalidation();
				return;
			}
			console.error('padmonk: bridge resolution failed:', error);
			if (retryTimer == null && !tornDown) {
				retryTimer = setTimeout(() => {
					retryTimer = null;
					scheduleResolve(false);
				}, 1000);
			}
		});
	return resolveChain;
}

// Last fully-resolved payload posted to MAIN. Starts null until worker
// authority actually resolves, so MAIN stays inert instead of treating an
// asset-only handshake as hydrated default config.
let lastResolvedPayload: BridgePayload | null = null;

/**
 * Post extension asset URLs only (does not carry a Config and does not complete
 * MAIN's config handshake).
 */
function postAssets(): void {
	window.postMessage({ __padmonk: 'assets', ...assetUrls() }, '*');
}

/** Post the fully-resolved payload (config + profiles + context) to MAIN. */
function postResolved(): void {
	if (!pstate) return;
	const config = projectProfileConfig(pstate, activeProfileId);
	const profiles = pstate.profiles.map((p) => ({ id: p.id, name: p.name }));
	const gameName = productId ? (pstate.seenGames[productId]?.name ?? null) : null;
	const gameImageUrl = productId ? (pstate.seenGames[productId]?.imageUrl ?? '') : '';
	const hasGameDefault = productId != null && pstate.gameDefaults[productId] != null;
	const contextDefaultProfileId = productId
		? (pstate.gameDefaults[productId] ?? pstate.globalDefaultProfileId)
		: pstate.globalDefaultProfileId;
	const contextScope: 'game' | 'global' = hasGameDefault ? 'game' : 'global';
	lastResolvedPayload = {
		__padmonk: 'config',
		config,
		...assetUrls(),
		profiles,
		activeProfileId,
		productId,
		slug,
		gameName,
		gameImageUrl,
		contextDefaultProfileId,
		contextScope,
	};
	window.postMessage(lastResolvedPayload, '*');
}

/** Best-effort auto-load toast: posted on a NAVIGATION into a game default. */
function postToast(profileName: string, gameName: string): void {
	window.postMessage({ __padmonk: 'toast', kind: 'profile-loaded', profileName, gameName }, '*');
}

// HANDSHAKE (fixes the dynamic-import race): the MAIN-world inject coordinator
// registers its `message` listener asynchronously (CRXJS loads it via dynamic
// import), so a single proactive post can land before MAIN is listening.
// Post asset URLs immediately, and reply to `hello` pings with assets plus
// `lastResolvedPayload` once worker authority has resolved.
postAssets();

/** Send one narrow durable mutation. Reply is acknowledgement only; resolve reads authority. */
async function mutateDurable(command: ProfilesMutationCommand): Promise<boolean> {
	const response = await mutateProfiles(command);
	if (!response.ok) {
		console.error('padmonk: bridge profiles mutation failed:', response.error);
		return false;
	}
	return true;
}

/**
 * Core per-frame/document resolution routine. Called on init, navigation, and
 * durable profiles-store changes. Resolves which profile this document should use,
 * persists the resolved TabProfile to storage.session, captures the game name
 * into the durable seen-games registry, and posts the resolved payload to MAIN.
 *
 * `isNavigation` distinguishes a nav from init/store so the auto-load toast only
 * fires when we NAVIGATE into a new game (not on initial load or a store edit).
 */
/**
 * Abort a resolve whose immutable route stamp no longer matches the live SPA
 * location. Cancels any metadata session still bound to the stale stamp and
 * queues a fresh resolve for the new route.
 */
function abortStaleRouteResolve(routePathname: string, routeProductId: string | null): boolean {
	const livePath = location.pathname;
	const liveProductId = gameRefFromPath(livePath)?.productId ?? null;
	if (livePath === routePathname && liveProductId === routeProductId) return false;
	// Stale stamp: never publish old product with current path.
	if (
		metadataRouteKey != null &&
		(routeProductId == null || metadataKey(routePathname, routeProductId) === metadataRouteKey)
	) {
		cancelMetadataSession();
	}
	scheduleResolve(true);
	return true;
}

async function resolveAndPost(isNavigation: boolean, resolutionGeneration: number): Promise<void> {
	// Immutable route stamp captured at resolve start — never re-read path for
	// product identity mid-flight; only revalidate against live location.
	const routePathname = location.pathname;
	const ref = gameRefFromPath(routePathname);
	const nextProductId = ref?.productId ?? null;
	const nextSlug = ref?.slug ?? null;
	const enteredNewGame = isNavigation && nextProductId != null && nextProductId !== productId;

	const fresh = await readProfilesAuthority();
	if (abortStaleRouteResolve(routePathname, nextProductId)) return;

	// Explicit choice survives same-document SPA navigation only. A full reload
	// gets a new token, ignores stale session data, then overwrites it below.
	const tab = tabId != null && frameId != null ? await readTabProfile(tabId, frameId) : null;
	if (abortStaleRouteResolve(routePathname, nextProductId)) return;
	const override = explicitOverrideForDocument(tab, documentToken, nextProductId);
	const resolvedId = resolveProfileId(fresh, nextProductId, override);
	// Carry explicit:true forward ONLY when this tab's explicit pick was actually
	// honored for this game (override present AND still resolvable). Otherwise the
	// record is auto-resolved — non-sticky.
	const explicit = override != null && resolvedId === override;

	// A newer explicit selection owns this tab. Do not let stale resolution publish
	// or write over it after storage awaits.
	if (!selectionCoordinator.canCommitResolution(resolutionGeneration)) return;
	if (abortStaleRouteResolve(routePathname, nextProductId)) return;

	// Publish the freshly-resolved context to module scope. Everything below this
	// point uses the LOCALS (nextProductId/nextSlug/resolvedId), not the module
	// vars, so a concurrent set-active-profile can't tear this run's writes.
	setProfilesState(fresh);
	productId = nextProductId;
	slug = nextSlug;
	activeProfileId = resolvedId;

	// Persist this frame's resolved record. Child frames use independent keys,
	// so they cannot replace the top document's explicit selection.
	if (
		tabId != null &&
		frameId != null &&
		selectionCoordinator.canCommitResolution(resolutionGeneration)
	) {
		await queueTabWrite(tabId, frameId, {
			productId: nextProductId,
			slug: nextSlug,
			profileId: resolvedId,
			documentToken,
			explicit,
		});
		if (abortStaleRouteResolve(routePathname, nextProductId)) return;
	}

	// Identity-bound metadata: use the resolve stamp (not a re-read of location)
	// so we never combine current path with an old product id.
	if (abortStaleRouteResolve(routePathname, nextProductId)) return;
	syncMetadataSession(routePathname, nextProductId);

	// Mutation replies are acknowledgements only. Reread both authorities right
	// before final publication: explicit selection can arrive while this resolve
	// waits on metadata persistence.
	const finalState = await readProfilesAuthority();
	if (abortStaleRouteResolve(routePathname, nextProductId)) return;
	const finalTab = tabId != null && frameId != null ? await readTabProfile(tabId, frameId) : null;
	if (abortStaleRouteResolve(routePathname, nextProductId)) return;
	if (!selectionCoordinator.canCommitResolution(resolutionGeneration)) return;
	const finalOverride = explicitOverrideForDocument(finalTab, documentToken, nextProductId);
	const finalId = resolveProfileId(finalState, nextProductId, finalOverride);
	setProfilesState(finalState);
	activeProfileId = finalId;
	productId = nextProductId;
	slug = nextSlug;
	if (
		tabId != null &&
		frameId != null &&
		selectionCoordinator.canCommitResolution(resolutionGeneration)
	) {
		await queueTabWrite(tabId, frameId, {
			productId: nextProductId,
			slug: nextSlug,
			profileId: finalId,
			documentToken,
			explicit: finalOverride != null && finalId === finalOverride,
		});
		if (abortStaleRouteResolve(routePathname, nextProductId)) return;
	}
	postResolved();

	// Auto-load toast only when navigation enters a game with a per-game default.
	if (enteredNewGame && nextProductId && finalState.gameDefaults[nextProductId] === finalId) {
		const profileName = finalState.profiles.find((p) => p.id === finalId)?.name ?? '';
		const gameName =
			finalState.seenGames[nextProductId]?.name ?? gameNameFromTitle('', nextSlug ?? '');
		postToast(profileName, gameName);
	}
}

// MAIN-to-isolated fallback. Page scripts can spoof this channel, so it accepts
// only exact narrow shapes; profile references are revalidated from fresh state.
window.addEventListener('message', (e) => {
	if (e.source !== window) return;
	const command = parseMainBridgeCommand(e.data);
	if (!command) return;

	switch (command.type) {
		case 'hello':
			postAssets();
			if (lastResolvedPayload !== null) {
				window.postMessage(lastResolvedPayload, '*');
			}
			return;
		case 'set-enabled':
			void setEnabledFromMain(command.enabled);
			return;
		case 'set-active-profile':
			void selectProfileFromMain(command.profileId);
			return;
		case 'save-as-default':
			void saveDefaultFromMain();
			return;
		case 'open-options':
			openOptionsFromMain();
			return;
	}
});

async function selectProfileFromMain(profileId: string): Promise<void> {
	// Read fresh authority before accepting page-world profile input. A removed or
	// stale profile must not become a sticky session override.
	const fresh = await readProfilesAuthority();
	if (!fresh.profiles.some((profile) => profile.id === profileId)) return;
	const ref = gameRefFromPath(location.pathname);
	selectionCoordinator.recordExplicitSelection();
	setProfilesState(fresh);
	activeProfileId = profileId;
	productId = ref?.productId ?? null;
	slug = ref?.slug ?? null;
	if (tabId != null && frameId != null) {
		await queueTabWrite(tabId, frameId, {
			productId,
			slug,
			profileId,
			documentToken,
			explicit: true,
		});
	}
	postResolved();
	// Reconcile any concurrent route/storage update without allowing it to replace
	// this explicit pick with a stale generation.
	scheduleResolve(false);
}

async function saveDefaultFromMain(): Promise<void> {
	const fresh = await readProfilesAuthority();
	if (!fresh.profiles.some((profile) => profile.id === activeProfileId)) return;
	const ref = gameRefFromPath(location.pathname);
	const command: ProfilesMutationCommand = ref
		? { type: 'set-game-default', productId: ref.productId, profileId: activeProfileId }
		: { type: 'set-global-default', profileId: activeProfileId };
	await mutateDurable(command);
	await scheduleResolve(false);
}

function openOptionsFromMain(): void {
	try {
		void chrome.runtime?.sendMessage?.({ __padmonk: 'open-options' });
	} catch {
		/* service worker unavailable */
	}
}

async function setEnabledFromMain(enabled: boolean): Promise<void> {
	// MAIN may have applied optimistic durable intent. Always reread and repost
	// worker authority after settlement, including rejected persistence, to roll it back.
	await mutateDurable({
		type: 'update-globals',
		patch: { enabled },
	});
	await scheduleResolve(false);
}

/**
 * Acquire this tab's id from the service worker (sender.tab.id is only knowable
 * there). Also learns top-frame refresh context before the first resolve so
 * background refresh never touches lastSeen. Promise form, guarded: if
 * chrome.runtime / sendMessage is unavailable or the worker doesn't answer,
 * tabId stays null and session reads/writes no-op gracefully.
 */
async function acquireTabId(): Promise<void> {
	// Worker may still be starting while a temporary tab reaches document_start.
	// Retry boundedly, but never classify a hinted document as normal on failure.
	const attempts = refreshHintedAtDocumentStart ? 3 : 1;
	for (let attempt = 0; attempt < attempts; attempt += 1) {
		try {
			const res = (await chrome.runtime?.sendMessage?.({ __padmonk: 'whoami' })) as
				| { tabId?: number | null; frameId?: number | null; refresh?: unknown }
				| undefined;
			tabId = typeof res?.tabId === 'number' ? res.tabId : null;
			frameId = typeof res?.frameId === 'number' ? res.frameId : null;
			// Refresh context is top-frame only; child frames never receive it.
			const nextRefresh =
				frameId === 0 && isWhoamiRefreshContext(res?.refresh) ? res.refresh : null;
			if (nextRefresh) {
				if (
					!refreshContext ||
					refreshContext.jobId !== nextRefresh.jobId ||
					refreshContext.attemptSurface !== nextRefresh.attemptSurface
				) {
					refreshContext = nextRefresh;
					resetRefreshTracking();
				}
				refreshClassification = refreshHintedAtDocumentStart ? 'confirmed' : 'not-hinted';
				return;
			}
			if (!refreshHintedAtDocumentStart) {
				refreshContext = null;
				return;
			}
		} catch {
			if (!refreshHintedAtDocumentStart) {
				tabId = null;
				frameId = null;
				refreshContext = null;
				return;
			}
		}
		if (attempt + 1 < attempts) await new Promise<void>((resolve) => setTimeout(resolve, 250));
	}
	// Hinted-but-unconfirmed means no session, no metadata sampling, no mutation.
	refreshContext = null;
	refreshClassification = refreshHintedAtDocumentStart ? 'failed' : 'not-hinted';
}

// Initial load: learn our tabId (+ optional refresh context) first so the
// resolved TabProfile can be keyed and refresh never touches lastSeen.
// Either branch still resolves so MAIN gets a config.
void acquireTabId().then(
	() => scheduleResolve(false),
	() => scheduleResolve(false),
);

// Navigation watch: Xbox is an SPA and the bridge loads once. Poll the pathname
// (mirrors inject.ts's 1s URL poll) and re-resolve on a change. Re-learn whoami
// so multi-surface refresh attempts pick up the new attemptSurface.
let lastPath = location.pathname;
navPollInterval = setInterval(() => {
	if (tornDown) return;
	if (location.pathname === lastPath) return;
	lastPath = location.pathname;
	void acquireTabId().then(
		() => scheduleResolve(true),
		() => scheduleResolve(true),
	);
}, 1000);

// Store-change watch: any Options/popup edit re-resolves this tab and re-posts.
// resolveAndPost reads fresh state itself, so we ignore the callback's argument.
unsubscribeProfiles = onProfilesChanged(() => scheduleResolve(false));

// Local-only diagnostics request from Popup ("Copy diagnostics").
let diagnosticsSeq = 0;
function requestMainDiagnostics(timeoutMs = 500): Promise<MainDiagnosticsSnapshot | null> {
	return new Promise((resolve) => {
		const requestId = `diag-${Date.now()}-${++diagnosticsSeq}`;
		let settled = false;
		const cleanup = (): void => {
			window.removeEventListener('message', onMessage);
			clearTimeout(timer);
		};
		const finish = (result: MainDiagnosticsSnapshot | null): void => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(result);
		};
		const onMessage = (event: MessageEvent): void => {
			if (event.source !== window) return;
			const data = event.data as Record<string, unknown> | null;
			if (!data || data.__padmonk !== DIAGNOSTICS_SNAPSHOT || data.requestId !== requestId) {
				return;
			}
			finish(parseMainDiagnosticsSnapshot(data.snapshot));
		};
		const timer = setTimeout(() => finish(null), timeoutMs);
		window.addEventListener('message', onMessage);
		window.postMessage({ __padmonk: GET_DIAGNOSTICS, requestId }, '*');
	});
}

function buildTabDiagnosticsReport(main: MainDiagnosticsSnapshot | null): TabDiagnosticsSnapshot {
	const cfg =
		pstate && activeProfileId
			? projectProfileConfig(pstate, activeProfileId)
			: normalizeConfig(undefined);
	const activeProfileName =
		pstate?.profiles.find((p) => p.id === activeProfileId)?.name ??
		pstate?.profiles[0]?.name ??
		'Default';
	let extensionVersion = 'unknown';
	try {
		extensionVersion = chrome.runtime?.getManifest?.().version ?? 'unknown';
	} catch {
		extensionVersion = 'unknown';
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
		activeProfileName,
		durableEnabled: cfg.enabled,
		showHud: cfg.showHud,
		lockPointerOnClick: cfg.lockPointerOnClick,
		locale: cfg.locale,
		toggleCombo: comboLabel(cfg.toggleCombo, 'en'),
		helpCombo: comboLabel(cfg.helpCombo, 'en'),
		main,
	};
}

let runtimeMessageListener:
	| ((
			msg: unknown,
			sender: chrome.runtime.MessageSender,
			sendResponse: (response?: unknown) => void,
	  ) => boolean | void)
	| null = null;

try {
	runtimeMessageListener = (msg, sender, sendResponse) => {
		const record = msg as { __padmonk?: unknown } | null;
		if (!record || record.__padmonk !== GET_DIAGNOSTICS) return;
		if (sender.id !== chrome.runtime?.id) return;
		void requestMainDiagnostics().then(
			(main) => sendResponse(buildTabDiagnosticsReport(main)),
			() => sendResponse(buildTabDiagnosticsReport(null)),
		);
		return true;
	};
	chrome.runtime?.onMessage?.addListener?.(runtimeMessageListener);
} catch {
	/* chrome.runtime unavailable */
}
