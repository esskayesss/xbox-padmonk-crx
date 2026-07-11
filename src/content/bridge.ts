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
import { gameNameFromTitle, gameRefFromPath, titleGameName } from './page-match';
import { MetadataRetryCoordinator } from './metadata-retry-coordinator';
import { SelectionCoordinator } from './selection-coordinator';
import { explicitOverrideForDocument } from './tab-profile-resolution';
import { parseMainBridgeCommand } from './bridge-command';
import type { Config } from '../core/types';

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

// Seen-games throttle: only upsert a given productId once per page load to avoid
// churn (document.title may settle late; we accept the first real name we see).
const touchedGames = new Set<string>();
// Name enrichment remains eligible after a fallback slug touch; title metadata
// often arrives after initial Xbox SPA render.
const capturedNames = new Set<string>();

// Poster-art throttle: stop scanning the DOM for a product's box art once we've
// captured a URL for it this page load (the durable record then persists it).
const capturedImages = new Set<string>();

/**
 * Best-effort poster/box-art URL for the current game, scraped from the live
 * page. Prefers the largest Microsoft Store catalog image already rendered
 * (store-images.s-microsoft.com — the box/hero art), falling back to an og:image
 * meta tag. Returns '' when nothing suitable is on the page (e.g. the bare
 * /stream/ surface). Cosmetic only; never gates resolution.
 */
function extractGameImageUrl(): string {
	try {
		let best = '';
		let bestArea = 0;
		for (const img of Array.from(document.images)) {
			const src = img.currentSrc || img.src;
			if (!src || !src.includes('store-images.s-microsoft.com')) continue;
			const area = (img.naturalWidth || img.width || 0) * (img.naturalHeight || img.height || 0);
			if (area >= bestArea) {
				bestArea = area;
				best = src;
			}
		}
		if (best) return best;
		const og = document.querySelector('meta[property="og:image"]')?.getAttribute('content') ?? '';
		return og.startsWith('http') ? og : '';
	} catch {
		return '';
	}
}

// Serialize resolveAndPost: init, the 1s nav poll, and onProfilesChanged can all
// fire concurrently. Each run reads/writes module-scoped resolution state and
// awaits storage — left unguarded, two runs interleave and tear the TabProfile /
// seen-games writes. Chain them so only one runs at a time (errors swallowed so a
// single failure can't wedge the chain).
let resolveChain: Promise<void> = Promise.resolve();
let retryTimer: ReturnType<typeof setTimeout> | null = null;
const selectionCoordinator = new SelectionCoordinator();
const metadataRetries = new MetadataRetryCoordinator();
let tabWriteChain: Promise<void> = Promise.resolve();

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
	resolveChain = resolveChain
		.then(() =>
			selectionCoordinator.resolveUntilStable((generation) =>
				resolveAndPost(isNavigation, generation),
			),
		)
		.catch((error: unknown) => {
			console.error('padmonk: bridge resolution failed:', error);
			if (retryTimer == null) {
				retryTimer = setTimeout(() => {
					retryTimer = null;
					scheduleResolve(false);
				}, 1000);
			}
		});
	return resolveChain;
}

// Empty per-frame context block — shape posted before (or absent) a
// resolution. Deduped here so the `lastPayload` seed and `post()` share one
// literal; `postResolved()` overrides every field with computed values.
const EMPTY_CONTEXT = {
	profiles: [] as { id: string; name: string }[],
	activeProfileId: '',
	productId: null as string | null,
	slug: null as string | null,
	gameName: null as string | null,
	gameImageUrl: '',
	contextDefaultProfileId: '',
	contextScope: 'global' as 'game' | 'global',
};

// The last full payload we posted — replayed verbatim when MAIN sends `hello`
// (handshake below). Seeded with assets + safe defaults so a `hello` that lands
// before the first resolution still gets the asset URLs.
let lastPayload: BridgePayload = {
	__padmonk: 'config',
	config: {},
	...assetUrls(),
	...EMPTY_CONTEXT,
};

/**
 * Post an asset-only payload (empty/standalone config) to MAIN. Used ONLY for
 * the proactive handshake post before storage is read — asset URLs don't depend
 * on storage, so MAIN can render with defaults until the first resolution lands.
 */
function post(config: Config | Record<string, never>): void {
	lastPayload = {
		__padmonk: 'config',
		config,
		...assetUrls(),
		...EMPTY_CONTEXT,
	};
	window.postMessage(lastPayload, '*');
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
	lastPayload = {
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
	window.postMessage(lastPayload, '*');
}

/** Best-effort auto-load toast: posted on a NAVIGATION into a game default. */
function postToast(profileName: string, gameName: string): void {
	window.postMessage({ __padmonk: 'toast', kind: 'profile-loaded', profileName, gameName }, '*');
}

// HANDSHAKE (fixes the dynamic-import race): the MAIN-world inject coordinator
// registers its `message` listener asynchronously (CRXJS loads it via dynamic
// import), so a single proactive post can land before MAIN is listening — and
// every asset URL silently goes missing. So we BOTH (a) post proactively, and
// (b) reply to MAIN's `hello` pings with the latest payload. Asset URLs do not
// depend on storage, so we post them immediately before worker authority resolves.
post({});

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
async function resolveAndPost(isNavigation: boolean, resolutionGeneration: number): Promise<void> {
	const ref = gameRefFromPath(location.pathname);
	const nextProductId = ref?.productId ?? null;
	const nextSlug = ref?.slug ?? null;
	const enteredNewGame = isNavigation && nextProductId != null && nextProductId !== productId;

	const fresh = await readProfilesAuthority();

	// Explicit choice survives same-document SPA navigation only. A full reload
	// gets a new token, ignores stale session data, then overwrites it below.
	const tab = tabId != null && frameId != null ? await readTabProfile(tabId, frameId) : null;
	const override = explicitOverrideForDocument(tab, documentToken, nextProductId);
	const resolvedId = resolveProfileId(fresh, nextProductId, override);
	// Carry explicit:true forward ONLY when this tab's explicit pick was actually
	// honored for this game (override present AND still resolvable). Otherwise the
	// record is auto-resolved — non-sticky.
	const explicit = override != null && resolvedId === override;

	// A newer explicit selection owns this tab. Do not let stale resolution publish
	// or write over it after storage awaits.
	if (!selectionCoordinator.canCommitResolution(resolutionGeneration)) return;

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
	}

	// Seen-games (durable label registry + poster art). Capture the human name and
	// box art once per game per load; only write when something actually differs.
	if (nextProductId) {
		const name = titleGameName(document.title);
		const imageUrl = extractGameImageUrl();
		const needsTouch = !touchedGames.has(nextProductId);
		const needsName = name !== '' && !capturedNames.has(nextProductId);
		const needsImage = imageUrl !== '' && !capturedImages.has(nextProductId);
		if (needsTouch || needsName || needsImage) {
			const committed = await mutateDurable({
				type: 'observe-seen-game',
				productId: nextProductId,
				observation: {
					...(name ? { name } : {}),
					...(nextSlug ? { slug: nextSlug } : {}),
					...(imageUrl ? { imageUrl } : {}),
					touchLastSeen: needsTouch,
				},
			});
			if (committed && needsTouch) touchedGames.add(nextProductId);
			if (committed && name) capturedNames.add(nextProductId);
			if (committed && imageUrl) capturedImages.add(nextProductId);
		}
		const existingGame = fresh.seenGames[nextProductId];
		const metadataMissing =
			(!capturedNames.has(nextProductId) && !existingGame?.name) ||
			(!capturedImages.has(nextProductId) && !existingGame?.imageUrl);
		if (metadataMissing) {
			metadataRetries.scheduleRetry(nextProductId, true, () => scheduleResolve(false));
		} else {
			metadataRetries.complete(nextProductId);
		}
	}

	// Mutation replies are acknowledgements only. Reread both authorities right
	// before final publication: explicit selection can arrive while this resolve
	// waits on metadata persistence.
	const finalState = await readProfilesAuthority();
	const finalTab = tabId != null && frameId != null ? await readTabProfile(tabId, frameId) : null;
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
	}
	postResolved();

	// Auto-load toast only when navigation enters a game with a per-game default.
	if (enteredNewGame && finalState.gameDefaults[nextProductId] === finalId) {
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
			window.postMessage(lastPayload, '*');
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
 * there). Promise form, guarded: if chrome.runtime / sendMessage is unavailable
 * or the worker doesn't answer, tabId stays null and session reads/writes no-op
 * gracefully — resolution then just uses the global default.
 */
async function acquireTabId(): Promise<void> {
	try {
		const res = (await chrome.runtime?.sendMessage?.({ __padmonk: 'whoami' })) as
			| { tabId?: number | null; frameId?: number | null }
			| undefined;
		tabId = typeof res?.tabId === 'number' ? res.tabId : null;
		frameId = typeof res?.frameId === 'number' ? res.frameId : null;
	} catch {
		tabId = null;
		frameId = null;
	}
}

// Initial load: learn our tabId first (so the resolved TabProfile can be keyed),
// then resolve + post. Either branch still resolves so MAIN gets a config.
void acquireTabId().then(
	() => scheduleResolve(false),
	() => scheduleResolve(false),
);

// Navigation watch: Xbox is an SPA and the bridge loads once. Poll the pathname
// (mirrors inject.ts's 1s URL poll) and re-resolve on a change.
let lastPath = location.pathname;
setInterval(() => {
	if (location.pathname === lastPath) return;
	lastPath = location.pathname;
	scheduleResolve(true);
}, 1000);

// Store-change watch: any Options/popup edit re-resolves this tab and re-posts.
// resolveAndPost reads fresh state itself, so we ignore the callback's argument.
onProfilesChanged(() => scheduleResolve(false));
