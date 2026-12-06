// Typed, framework-free storage layer for profile persistence.
//
// Durable initialization may repair, recover, migrate, or seed. Only the
// service-worker ProfilesMutationOwner calls initializeProfilesState(), on its
// serialized authority tail. Other consumers read its worker route; they never
// cause local/sync writes. Session records are ephemeral tab+frame state.
//
// This module owns the durable `profiles` key (the ProfilesState store) and the
// ephemeral per-frame `tab:${tabId}:frame:${frameId}` records in chrome.storage.session. It is the
// chrome-aware companion to the PURE core/profiles.ts (which owns the shapes and
// every transform but knows nothing about chrome.* or storage).
//
// Durable storage invariants:
//   - chrome.storage.local is the FAST, LIVE store. Worker authority reads it
//     first; local onChanged is the instant live-update notification path.
//   - chrome.storage.sync is the cross-device BACKUP. It is slower, rate-limited,
//     and quota-constrained, so we only write it on a shared 400ms debounce and
//     only ever READ it as a fallback for installs that predate the local store.
//   - On a sync-only profile worker initialization MIGRATES into local.
//   - A LEGACY install only has the old flat `config` key: worker initialization
//     migrates it into a ProfilesState, persists `profiles`, then deletes legacy
//     keys only after verified destination persistence.
//
// All durable reads pass through normalizeProfilesState so callers always get a
// complete, invariant-satisfying ProfilesState (>= 1 profile, valid defaults,
// clamped numerics, recovered bindings) — never a partial/old/untrusted shape.
//
// The session store is in-memory and keyed by tab+frame. Every access is GUARDED because
// chrome.storage.session is unavailable in the MAIN world and in vitest; missing
// session support degrades to null/no-op rather than throwing.

import { resolveUiLocale } from '../core/i18n';
import {
	type ProfilesState,
	type TabProfile,
	SCHEMA_VERSION,
	isCanonicalProfilesState,
	migrateLegacyConfig,
	normalizeProfilesState,
} from '../core/profiles';

/** Durable store key — the new ProfilesState home. */
const KEY = 'profiles';
/** Legacy flat-Config key we migrate FROM and then delete. */
const LEGACY_KEY = 'config';
/** Session key prefix for a tab/frame record. */
const TAB_PREFIX = 'tab:';
const SYNC_DEBOUNCE_MS = 400;

// Chrome Sync permits 8,192 bytes/item and 102,400 bytes total. Publishing is
// index-last, so old committed chunks and new chunks coexist briefly. Cap decoded
// data at 24 KiB: 32,768 base64 bytes become six 6,000-byte chunks; two complete
// generations, their keys, and two conservative index reserves remain below quota.
const SYNC_INDEX_KEY = 'profiles:sync-index';
const SYNC_CHUNK_PREFIX = 'profiles:sync:';
const SYNC_FORMAT_VERSION = 1;
const SYNC_CHUNK_BYTES = 6_000;
const CHROME_SYNC_ITEM_BYTES = 8_192;
const CHROME_SYNC_MAX_ITEMS = 512;
const CHROME_SYNC_TOTAL_BYTES = 102_400;
const SYNC_MAX_BYTE_LENGTH = 24 * 1024;
const SYNC_MAX_ENCODED_BYTES = Math.ceil(SYNC_MAX_BYTE_LENGTH / 3) * 4;
const SYNC_MAX_CHUNK_COUNT = Math.ceil(SYNC_MAX_ENCODED_BYTES / SYNC_CHUNK_BYTES);
const SYNC_MAX_GENERATION_LENGTH = 32;
const SYNC_MAX_CHUNK_KEY_BYTES =
	SYNC_CHUNK_PREFIX.length +
	SYNC_MAX_GENERATION_LENGTH +
	1 +
	String(SYNC_MAX_CHUNK_COUNT - 1).length;
const SYNC_MAX_INDEX_BYTES = 256;
const SYNC_MAX_GENERATION_STORAGE_BYTES =
	SYNC_MAX_ENCODED_BYTES + SYNC_MAX_CHUNK_COUNT * (SYNC_MAX_CHUNK_KEY_BYTES + 2);
const SYNC_TWO_GENERATION_STORAGE_BYTES =
	2 * SYNC_MAX_GENERATION_STORAGE_BYTES + 2 * SYNC_MAX_INDEX_BYTES;

if (
	SYNC_MAX_CHUNK_COUNT >= CHROME_SYNC_MAX_ITEMS ||
	SYNC_TWO_GENERATION_STORAGE_BYTES > CHROME_SYNC_TOTAL_BYTES
)
	throw new Error('padmonk: profiles Sync backup quota budget is unsafe');

interface SyncIndex {
	format: number;
	generation: string;
	chunkCount: number;
	byteLength: number;
	revision: number;
}

type SyncBackupRead =
	| { state: ProfilesState; foundArtifacts: true }
	| { state: null; foundArtifacts: boolean };

/**
 * Detect the browser UI language and resolve it to a supported locale for
 * first-run seeding. Guarded: chrome.i18n is absent in the MAIN-world content
 * script and in vitest, so any failure falls back to the base locale.
 */
function detectUiLocale(): ProfilesState['globals']['locale'] {
	try {
		const ui = chrome?.i18n?.getUILanguage?.() ?? '';
		return resolveUiLocale(ui);
	} catch {
		return resolveUiLocale('');
	}
}

/** Turn Chrome's callback-scoped lastError into a rejected promise. */
function runtimeError(operation: string): Error | null {
	const message = chrome.runtime?.lastError?.message;
	return message ? new Error(`padmonk: profiles ${operation} failed: ${message}`) : null;
}

/** Promise-wrapped chrome.storage.<area>.get(key). Resolves absent as undefined. */
function rawGet(area: chrome.storage.StorageArea, key: string): Promise<unknown> {
	return new Promise((resolve, reject) => {
		try {
			area.get(key, (res) => {
				const error = runtimeError('read');
				if (error) {
					reject(error);
					return;
				}
				resolve(res ? res[key] : undefined);
			});
		} catch (error) {
			reject(error);
		}
	});
}

/** Promise-wrapped chrome.storage.<area>.set({ [key]: value }). */
function rawSet(area: chrome.storage.StorageArea, key: string, value: unknown): Promise<void> {
	return new Promise((resolve, reject) => {
		try {
			area.set({ [key]: value }, () => {
				const error = runtimeError('write');
				if (error) {
					reject(error);
					return;
				}
				resolve();
			});
		} catch (error) {
			reject(error);
		}
	});
}

/** Promise-wrapped chrome.storage.<area>.remove(key). */
function rawRemove(area: chrome.storage.StorageArea, key: string): Promise<void> {
	return new Promise((resolve, reject) => {
		try {
			area.remove(key, () => {
				const error = runtimeError('remove');
				if (error) {
					reject(error);
					return;
				}
				resolve();
			});
		} catch (error) {
			reject(error);
		}
	});
}

/** JSON-shaped storage data can be compared exactly after canonicalization. */
function sameStoredValue(left: unknown, right: unknown): boolean {
	try {
		return JSON.stringify(left) === JSON.stringify(right);
	} catch {
		return false;
	}
}

/**
 * Normalize local data during worker-owned initialization. A changed shape is
 * repaired through normal write flow; later reads stay write-free.
 */
async function initializeLocalState(raw: unknown): Promise<ProfilesState> {
	const normalized = normalizeProfilesState(raw);
	if (!sameStoredValue(raw, normalized)) await writeProfilesState(normalized);
	return normalized;
}

/** Byte length must use UTF-8; string.length corrupts non-ASCII profile names. */
function utf8Bytes(value: string): number {
	return new TextEncoder().encode(value).byteLength;
}

function toBase64(value: string): string {
	const bytes = new TextEncoder().encode(value);
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

function fromBase64(value: string): string | null {
	try {
		const binary = atob(value);
		const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
		const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		return toBase64(decoded) === value ? decoded : null;
	} catch {
		return null;
	}
}

function chunkKey(generation: string, index: number): string {
	return `${SYNC_CHUNK_PREFIX}${generation}:${index}`;
}

function isSyncIndex(value: unknown): value is SyncIndex {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
	const index = value as Record<string, unknown>;
	return (
		Object.keys(index).every((key) =>
			['format', 'generation', 'chunkCount', 'byteLength', 'revision'].includes(key),
		) &&
		index.format === SYNC_FORMAT_VERSION &&
		typeof index.generation === 'string' &&
		/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(index.generation) &&
		typeof index.chunkCount === 'number' &&
		Number.isInteger(index.chunkCount) &&
		index.chunkCount > 0 &&
		index.chunkCount <= SYNC_MAX_CHUNK_COUNT &&
		typeof index.byteLength === 'number' &&
		Number.isInteger(index.byteLength) &&
		index.byteLength >= 0 &&
		index.byteLength <= SYNC_MAX_BYTE_LENGTH &&
		typeof index.revision === 'number' &&
		Number.isInteger(index.revision) &&
		index.revision >= 0
	);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Old monolithic Sync records predate `revision`. Recognize their complete
 * ProfilesState envelope before assigning revision 0; never normalize arbitrary
 * Sync values into a synthetic Default profile.
 */
function migrateLegacySyncMonolith(value: unknown): ProfilesState | null {
	if (!isPlainRecord(value)) return null;
	const expectedKeys = [
		'version',
		'profiles',
		'globalDefaultProfileId',
		'gameDefaults',
		'seenGames',
		'globals',
	];
	if (
		Object.keys(value).length !== expectedKeys.length ||
		!expectedKeys.every((key) => Object.hasOwn(value, key)) ||
		value.version !== SCHEMA_VERSION ||
		!Array.isArray(value.profiles) ||
		value.profiles.length === 0 ||
		typeof value.globalDefaultProfileId !== 'string' ||
		value.globalDefaultProfileId.length === 0 ||
		!isPlainRecord(value.gameDefaults) ||
		!Object.values(value.gameDefaults).every(
			(profileId) => typeof profileId === 'string' && profileId.length > 0,
		) ||
		!isPlainRecord(value.seenGames) ||
		!isPlainRecord(value.globals) ||
		typeof value.globals.enabled !== 'boolean' ||
		typeof value.globals.locale !== 'string' ||
		!isPlainRecord(value.globals.toggleCombo) ||
		!isPlainRecord(value.globals.helpCombo)
	)
		return null;

	const migrated = { ...value, revision: 0 };
	return isCanonicalProfilesState(migrated) ? normalizeProfilesState(migrated) : null;
}

function readLegacySyncMonolith(value: unknown): ProfilesState | null {
	if (isCanonicalProfilesState(value)) return normalizeProfilesState(value);
	return migrateLegacySyncMonolith(value);
}

function readChunkedSyncBackup(
	index: SyncIndex,
	items: Record<string, unknown>,
): ProfilesState | null {
	const chunks: string[] = [];
	for (let chunk = 0; chunk < index.chunkCount; chunk++) {
		const value = items[chunkKey(index.generation, chunk)];
		if (typeof value !== 'string') return null;
		chunks.push(value);
	}
	const json = fromBase64(chunks.join(''));
	if (json == null || utf8Bytes(json) !== index.byteLength) return null;
	try {
		const parsed: unknown = JSON.parse(json);
		if (
			!isCanonicalProfilesState(parsed) ||
			parsed.revision !== index.revision ||
			Object.keys(parsed.seenGames).length !== 0
		)
			return null;
		return normalizeProfilesState(parsed);
	} catch {
		return null;
	}
}

/**
 * Reads a complete chunked snapshot, or old shipped monolithic `profiles` data.
 * Committed broken backups (present `SYNC_INDEX_KEY` with invalid metadata or
 * missing/corrupt chunks, or malformed monolithic `profiles`) fail closed so
 * initialization rejects visibly without touching Sync. Uncommitted orphan
 * chunks (`profiles:sync:...` with no `SYNC_INDEX_KEY` and no monolithic
 * `profiles`) are treated as no committed Sync backup (`foundArtifacts: false`)
 * without deleting potentially in-progress chunks from another device.
 */
async function readSyncBackup(): Promise<SyncBackupRead> {
	const items = await rawGetAll(chrome.storage.sync);
	const hasIndex = Object.hasOwn(items, SYNC_INDEX_KEY);
	const index = items[SYNC_INDEX_KEY];
	if (isSyncIndex(index)) {
		const state = readChunkedSyncBackup(index, items);
		if (state) return { state, foundArtifacts: true };
	}

	// Existing released versions stored state under this monolithic key. Accept
	// only canonical state, or explicit revision-0 migration from old envelope.
	// Corrupt values remain untouched and block unsafe first-run seeding.
	if (Object.hasOwn(items, KEY)) {
		const state = readLegacySyncMonolith(items[KEY]);
		return state ? { state, foundArtifacts: true } : { state: null, foundArtifacts: true };
	}
	return { state: null, foundArtifacts: hasIndex };
}

/**
 * Initialize durable ProfilesState on worker authority queue only.
 *
 * Read order: local profiles → valid chunked/legacy sync profiles → legacy flat
 * config → first-run seed. Invalid Sync artifacts fail closed rather than
 * manufacturing a Default profile over recoverable data.
 */
export async function initializeProfilesState(): Promise<ProfilesState> {
	const local = await rawGet(chrome.storage.local, KEY);
	if (local != null) return initializeLocalState(local);

	const sync = await readSyncBackup();
	if (sync.state) {
		// Recovery establishes local live authority first. writeProfilesState schedules
		// chunked migration without waiting for quota-limited Sync work.
		await writeProfilesState(sync.state);
		return sync.state;
	}
	if (sync.foundArtifacts)
		throw new Error('padmonk: profiles Sync backup is incomplete or corrupt');

	const legacyLocal = await rawGet(chrome.storage.local, LEGACY_KEY);
	const legacy = legacyLocal != null ? legacyLocal : await rawGet(chrome.storage.sync, LEGACY_KEY);
	if (legacy != null) {
		const migrated = migrateLegacyConfig(legacy);
		await writeProfilesState(migrated);
		await rawRemove(chrome.storage.local, LEGACY_KEY);
		await rawRemove(chrome.storage.sync, LEGACY_KEY);
		return migrated;
	}

	const seeded = normalizeProfilesState(undefined);
	seeded.globals.locale = detectUiLocale();
	await rawSet(chrome.storage.local, KEY, seeded);
	return seeded;
}

function newSyncGeneration(): string {
	const random = Math.random().toString(36).slice(2, 10) || '0';
	return `${Date.now().toString(36)}-${random}`;
}

function syncEntryBytes(key: string, value: unknown): number {
	return utf8Bytes(key) + utf8Bytes(JSON.stringify(value));
}

async function cleanUncommittedSyncGeneration(generation: string, keys: string[]): Promise<void> {
	try {
		// Never remove a generation after it won index publication. On read failure,
		// retain chunks: leaking own data is safer than deleting current backup.
		const currentIndex = await rawGet(chrome.storage.sync, SYNC_INDEX_KEY);
		if (isSyncIndex(currentIndex) && currentIndex.generation === generation) return;
		await rawRemoveMany(chrome.storage.sync, keys);
	} catch (error) {
		console.error('padmonk: profiles Sync uncommitted-generation cleanup failed:', error);
	}
}

async function cleanCommittedSyncBackup(
	generation: string,
	previousIndex: SyncIndex | null,
): Promise<void> {
	try {
		// Recheck immediately before deleting predecessor: another device may have
		// published while this writer was finishing its own index-last commit.
		const currentIndex = await rawGet(chrome.storage.sync, SYNC_INDEX_KEY);
		if (!isSyncIndex(currentIndex) || currentIndex.generation !== generation) return;
		const obsolete = [
			KEY,
			...(previousIndex
				? Array.from({ length: previousIndex.chunkCount }, (_, index) =>
						chunkKey(previousIndex.generation, index),
					)
				: []),
		];
		await rawRemoveMany(chrome.storage.sync, obsolete);
	} catch (error) {
		console.error('padmonk: profiles Sync committed-generation cleanup failed:', error);
	}
}

/** Write chunks first; publish one small index last; cleanup only known generations. */
async function writeSyncBackup(state: ProfilesState): Promise<void> {
	const rawPreviousIndex = await rawGet(chrome.storage.sync, SYNC_INDEX_KEY);
	const previousIndex = isSyncIndex(rawPreviousIndex) ? rawPreviousIndex : null;
	const canonical = normalizeProfilesState({ ...state, seenGames: {} });
	const json = JSON.stringify(canonical);
	const byteLength = utf8Bytes(json);
	const encoded = toBase64(json);
	const chunkCount = Math.ceil(encoded.length / SYNC_CHUNK_BYTES);
	if (byteLength > SYNC_MAX_BYTE_LENGTH || chunkCount > SYNC_MAX_CHUNK_COUNT)
		throw new Error(
			`padmonk: profiles Sync backup unavailable: payload exceeds ${SYNC_MAX_BYTE_LENGTH}-byte decoded ceiling; local state remains safe`,
		);
	const generation = newSyncGeneration();
	const chunks = Array.from({ length: chunkCount }, (_, index) =>
		encoded.slice(index * SYNC_CHUNK_BYTES, (index + 1) * SYNC_CHUNK_BYTES),
	);
	const keys = chunks.map((_, index) => chunkKey(generation, index));
	const published: SyncIndex = {
		format: SYNC_FORMAT_VERSION,
		generation,
		chunkCount,
		byteLength,
		revision: canonical.revision,
	};

	try {
		for (const [index, chunk] of chunks.entries()) {
			const key = keys[index];
			if (syncEntryBytes(key, chunk) >= CHROME_SYNC_ITEM_BYTES)
				throw new Error('padmonk: profiles Sync chunk exceeds Chrome item quota');
			await rawSet(chrome.storage.sync, key, chunk);
		}
		if (syncEntryBytes(SYNC_INDEX_KEY, published) >= CHROME_SYNC_ITEM_BYTES)
			throw new Error('padmonk: profiles Sync index exceeds Chrome item quota');
		await rawSet(chrome.storage.sync, SYNC_INDEX_KEY, published);
	} catch (error) {
		await cleanUncommittedSyncGeneration(generation, keys);
		throw error;
	}

	await cleanCommittedSyncBackup(generation, previousIndex);
}

let syncTimer: ReturnType<typeof setTimeout> | null = null;
let syncBackupTail: Promise<void> = Promise.resolve();

function scheduleSyncBackup(state: ProfilesState): void {
	if (syncTimer != null) clearTimeout(syncTimer);
	syncTimer = setTimeout(() => {
		syncTimer = null;
		syncBackupTail = syncBackupTail.catch(() => undefined).then(() => writeSyncBackup(state));
		void syncBackupTail.catch((error: unknown) => {
			console.error('padmonk: profiles sync backup failed:', error);
		});
	}, SYNC_DEBOUNCE_MS);
}

/**
 * Persists local authority first, then schedules an index-last Sync backup.
 * The returned promise never waits for Sync, so mutations remain responsive
 * when Sync quota/network work fails.
 */
export function writeProfilesState(state: ProfilesState): Promise<void> {
	const normalized = normalizeProfilesState(state);
	return rawSet(chrome.storage.local, KEY, normalized).then(() => {
		scheduleSyncBackup(normalized);
	});
}

/**
 * Subscribe to live ProfilesState changes from local only. Sync is backup and
 * startup fallback; its intentionally stripped seenGames must never enter live
 * consumers. The new local value is normalized before invoking cb.
 */
export function onProfilesChanged(cb: (state: ProfilesState) => void): () => void {
	let observedRevision = -1;
	const listener = (
		changes: { [key: string]: chrome.storage.StorageChange },
		area: chrome.storage.AreaName,
	): void => {
		if (area === 'local' && changes[KEY]) {
			const next = normalizeProfilesState(changes[KEY].newValue);
			if (next.revision < observedRevision) return;
			observedRevision = next.revision;
			cb(next);
		}
	};
	try {
		chrome.storage.onChanged.addListener(listener);
	} catch {
		return () => {};
	}
	return () => {
		try {
			chrome.storage.onChanged.removeListener(listener);
		} catch {
			/* no-op */
		}
	};
}

// ---------------------------------------------------------------------------
// Session helpers — chrome.storage.session, in-memory, keyed by tab and frame.
//
// Every access is guarded: chrome.storage.session is undefined in MAIN world and
// vitest unless mocked. Missing session support degrades to null/no-op.
// ---------------------------------------------------------------------------

/** The session area if it exists in this world, else null. */
function sessionArea(): chrome.storage.StorageArea | null {
	try {
		return chrome?.storage?.session ?? null;
	} catch {
		return null;
	}
}

/** Build the session key for one frame. Frame 0 is the top document. */
function tabFrameKey(tabId: number, frameId: number): string {
	return `${TAB_PREFIX}${tabId}:frame:${frameId}`;
}

/** Legacy top-frame key written before frame identity became part of the key. */
function legacyTabKey(tabId: number): string {
	return `${TAB_PREFIX}${tabId}`;
}

function parseTabFrameKey(key: string): { tabId: number; frameId: number } | null {
	const match = /^tab:(\d+):frame:(\d+)$/.exec(key);
	if (!match) return null;
	const tabId = Number(match[1]);
	const frameId = Number(match[2]);
	return Number.isFinite(tabId) && Number.isFinite(frameId) ? { tabId, frameId } : null;
}

function parseTabIdFromSessionKey(key: string): number | null {
	const frame = parseTabFrameKey(key);
	if (frame) return frame.tabId;
	const legacy = /^tab:(\d+)$/.exec(key);
	if (!legacy) return null;
	const tabId = Number(legacy[1]);
	return Number.isFinite(tabId) ? tabId : null;
}

/** List all tab IDs that currently have ephemeral profile records in session storage. */
export async function listTrackedTabIds(): Promise<Set<number>> {
	const area = sessionArea();
	const ids = new Set<number>();
	if (area == null) return ids;
	const all = await rawGetAll(area);
	for (const key of Object.keys(all)) {
		const tabId = parseTabIdFromSessionKey(key);
		if (tabId !== null) ids.add(tabId);
	}
	return ids;
}

function rawGetAll(area: chrome.storage.StorageArea): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		try {
			area.get(null, (res) => {
				const error = runtimeError('read');
				if (error) return reject(error);
				resolve(res ?? {});
			});
		} catch (error) {
			reject(error);
		}
	});
}

function rawRemoveMany(area: chrome.storage.StorageArea, keys: string[]): Promise<void> {
	if (keys.length === 0) return Promise.resolve();
	return new Promise((resolve, reject) => {
		try {
			area.remove(keys, () => {
				const error = runtimeError('remove');
				if (error) return reject(error);
				resolve();
			});
		} catch (error) {
			reject(error);
		}
	});
}

/**
 * Validate an untrusted session value into a TabProfile, or null when the shape
 * is wrong. The session store is writable by untrusted contexts, so every read
 * is validated here (productId/slug are string|null, profileId is a string) to
 * keep the module's "all reads validated" discipline honest.
 */
function normalizeTabProfile(raw: unknown): TabProfile | null {
	if (typeof raw !== 'object' || raw === null) return null;
	const r = raw as Record<string, unknown>;
	const productIdOk = r.productId === null || typeof r.productId === 'string';
	const slugOk = r.slug === null || typeof r.slug === 'string';
	if (!productIdOk || !slugOk || typeof r.profileId !== 'string') return null;
	const documentToken = typeof r.documentToken === 'string' ? r.documentToken : '';
	return {
		productId: r.productId as string | null,
		slug: r.slug as string | null,
		profileId: r.profileId,
		documentToken,
		// Legacy records lack a document token, so never revive their explicit pick.
		explicit: r.explicit === true && documentToken !== '',
	};
}

/**
 * Read a tab's ephemeral profile record. Resolves null when the entry is absent
 * OR the session area is unavailable (MAIN world / vitest).
 */
export async function readTabProfile(tabId: number, frameId = 0): Promise<TabProfile | null> {
	const area = sessionArea();
	if (area == null) return null;
	const key = tabFrameKey(tabId, frameId);
	const raw = await rawGet(area, key);
	if (raw !== undefined || frameId !== 0) return normalizeTabProfile(raw);

	// One-time compatibility migration for old top-frame-only records. Children
	// never consume this key, so their resolution cannot overwrite top selection.
	const legacy = await rawGet(area, legacyTabKey(tabId));
	const normalized = normalizeTabProfile(legacy);
	if (!normalized) return null;
	await rawSet(area, key, normalized);
	await rawRemove(area, legacyTabKey(tabId));
	return normalized;
}

/** Write one frame's ephemeral profile record. */
export async function writeTabProfile(
	tabId: number,
	frameId: number,
	tab: TabProfile,
): Promise<void> {
	const area = sessionArea();
	if (area == null) return;
	await rawSet(area, tabFrameKey(tabId, frameId), tab);
}

/** Remove every frame record for one closed tab, including old top-frame key. */
export async function clearTabProfiles(tabId: number): Promise<void> {
	const area = sessionArea();
	if (area == null) return;
	const all = await rawGetAll(area);
	const keys = Object.keys(all).filter(
		(key) => key === legacyTabKey(tabId) || parseTabFrameKey(key)?.tabId === tabId,
	);
	await rawRemoveMany(area, keys);
}

/**
 * Grant untrusted contexts (content scripts in the MAIN/ISOLATED world) the
 * ability to write chrome.storage.session. Missing API is a compatibility
 * no-op. Invocation failure rejects so worker lifecycle owns logging/retry.
 */
export async function setSessionAccessLevel(): Promise<void> {
	const area = sessionArea() as
		| (chrome.storage.StorageArea & {
				setAccessLevel?: (opts: { accessLevel: string }) => Promise<void> | void;
		  })
		| null;
	if (area == null || typeof area.setAccessLevel !== 'function') return;
	await area.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' });
}

/**
 * Subscribe to per-frame session changes. Filters storage.onChanged to the
 * 'session' area, parses `tab:${id}:frame:${id}` keys, and invokes cb with both
 * identities plus next record (or null on removal). Returns an unsubscribe.
 */
export function onTabProfileChanged(
	cb: (tabId: number, frameId: number, tab: TabProfile | null) => void,
): () => void {
	const listener = (
		changes: { [key: string]: chrome.storage.StorageChange },
		area: chrome.storage.AreaName,
	): void => {
		if (area !== 'session') return;
		for (const [key, change] of Object.entries(changes)) {
			const identity = parseTabFrameKey(key);
			if (!identity) continue;
			const next = normalizeTabProfile(change.newValue);
			cb(identity.tabId, identity.frameId, next);
		}
	};
	try {
		chrome.storage.onChanged.addListener(listener);
	} catch {
		return () => {};
	}
	return () => {
		try {
			chrome.storage.onChanged.removeListener(listener);
		} catch {
			/* no-op */
		}
	};
}
