import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config';
import { normalizeProfilesState } from '../src/core/profiles';
import type { ProfilesState } from '../src/core/profiles';

// ---- in-memory chrome.storage mock -----------------------------------------
//
// Models chrome.storage.local + .sync + .session as plain object stores plus a
// shared onChanged dispatcher, so we can assert local-first reads, sync->local
// migration, legacy-config migration + key removal, the debounced sync backup,
// onChanged normalization, and tab/frame session round-trips without a real
// browser. .session additionally carries a setAccessLevel spy.

type Store = Record<string, unknown>;
type ChangeListener = (
	changes: { [key: string]: chrome.storage.StorageChange },
	area: chrome.storage.AreaName,
) => void;

let localStore: Store;
let syncStore: Store;
let sessionStore: Store;
let listeners: ChangeListener[];
let setAccessLevelSpy: ReturnType<typeof vi.fn>;
let lastErrorMessage: string | undefined;
let syncOperations: string[];
let syncQuotaBytes: number | null;

const SYNC_INDEX_KEY = 'profiles:sync-index';
const SYNC_CHUNK_PREFIX = 'profiles:sync:';
const CHROME_SYNC_TOTAL_BYTES = 102_400;
const SYNC_MAX_DECODED_BYTES = 24 * 1024;

function storageBytes(store: Store): number {
	return Object.entries(store).reduce(
		(total, [key, value]) =>
			total + new TextEncoder().encode(key + JSON.stringify(value)).byteLength,
		0,
	);
}

function makeArea(store: () => Store, area: chrome.storage.AreaName) {
	return {
		get(key: string | null, cb: (items: Store) => void) {
			const s = store();
			cb(key === null ? { ...s } : key in s ? { [key]: s[key] } : {});
		},
		set(items: Store, cb?: () => void) {
			if (area === 'sync') syncOperations.push(`set:${Object.keys(items).join(',')}`);
			const s = store();
			if (
				area === 'sync' &&
				syncQuotaBytes !== null &&
				storageBytes({ ...s, ...items }) > syncQuotaBytes
			) {
				lastErrorMessage = 'MAX_TOTAL_BYTES quota exceeded';
				cb?.();
				lastErrorMessage = undefined;
				return;
			}
			const changes: { [k: string]: chrome.storage.StorageChange } = {};
			for (const [k, v] of Object.entries(items)) {
				changes[k] = { oldValue: s[k], newValue: v };
				s[k] = v;
			}
			cb?.();
			for (const l of listeners) l(changes, area);
		},
		remove(key: string | string[], cb?: () => void) {
			if (area === 'sync')
				syncOperations.push(`remove:${(Array.isArray(key) ? key : [key]).join(',')}`);
			const s = store();
			const changes: { [k: string]: chrome.storage.StorageChange } = {};
			for (const current of Array.isArray(key) ? key : [key]) {
				if (!(current in s)) continue;
				changes[current] = { oldValue: s[current], newValue: undefined };
				delete s[current];
			}
			cb?.();
			for (const l of listeners) l(changes, area);
		},
	};
}

function installChrome(withSession = true) {
	const session = makeArea(() => sessionStore, 'session') as ReturnType<typeof makeArea> & {
		setAccessLevel: ReturnType<typeof vi.fn>;
	};
	session.setAccessLevel = setAccessLevelSpy;
	(globalThis as unknown as { chrome: unknown }).chrome = {
		runtime: {
			get lastError() {
				return lastErrorMessage ? { message: lastErrorMessage } : undefined;
			},
		},
		storage: {
			local: makeArea(() => localStore, 'local'),
			sync: makeArea(() => syncStore, 'sync'),
			...(withSession ? { session } : {}),
			onChanged: {
				addListener: (l: ChangeListener) => listeners.push(l),
				removeListener: (l: ChangeListener) => {
					listeners = listeners.filter((x) => x !== l);
				},
			},
		},
	};
}

beforeEach(() => {
	localStore = {};
	syncStore = {};
	sessionStore = {};
	listeners = [];
	setAccessLevelSpy = vi.fn(() => Promise.resolve());
	lastErrorMessage = undefined;
	syncOperations = [];
	syncQuotaBytes = null;
	vi.useFakeTimers();
	installChrome();
});

afterEach(() => {
	vi.useRealTimers();
	vi.resetModules();
});

// Re-import fresh each test so the module-level debounce timer is isolated.
function loadStorage() {
	return import('../src/shared/profiles-storage');
}

function syncChunkKeys(): string[] {
	return Object.keys(syncStore).filter((key) => key.startsWith(SYNC_CHUNK_PREFIX));
}

function readChunkedSyncState(): ProfilesState {
	const index = syncStore[SYNC_INDEX_KEY] as { generation: string; chunkCount: number };
	const encoded = Array.from(
		{ length: index.chunkCount },
		(_, chunk) => syncStore[`${SYNC_CHUNK_PREFIX}${index.generation}:${chunk}`] as string,
	).join('');
	const binary = atob(encoded);
	const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
	try {
		return JSON.parse(new TextDecoder().decode(bytes)) as ProfilesState;
	} catch (error) {
		throw new Error(`invalid test Sync backup: ${String(error)}`);
	}
}

function putChunkedGeneration(generation: string, state: ProfilesState): string[] {
	const json = JSON.stringify(normalizeProfilesState({ ...state, seenGames: {} }));
	const bytes = new TextEncoder().encode(json);
	const binary = String.fromCharCode(...bytes);
	const encoded = btoa(binary);
	const chunks = Array.from({ length: Math.ceil(encoded.length / 6_000) }, (_, index) =>
		encoded.slice(index * 6_000, (index + 1) * 6_000),
	);
	for (const [index, chunk] of chunks.entries()) {
		syncStore[`${SYNC_CHUNK_PREFIX}${generation}:${index}`] = chunk;
	}
	syncStore[SYNC_INDEX_KEY] = {
		format: 1,
		generation,
		chunkCount: chunks.length,
		byteLength: bytes.byteLength,
		revision: state.revision,
	};
	return chunks.map((_, index) => `${SYNC_CHUNK_PREFIX}${generation}:${index}`);
}

async function flushSyncBackup(): Promise<void> {
	await vi.advanceTimersByTimeAsync(400);
}

function syncPayloadBytes(state: ProfilesState): number {
	return new TextEncoder().encode(JSON.stringify({ ...state, seenGames: {} })).byteLength;
}

function maxSyncPayloadState(locale: ProfilesState['globals']['locale']): ProfilesState {
	const base = normalizeProfilesState(undefined);
	const profileId = base.profiles[0].id;
	const withoutDefaults = normalizeProfilesState({
		...base,
		globals: { ...base.globals, locale },
		gameDefaults: {},
	});
	const keyLength =
		SYNC_MAX_DECODED_BYTES -
		syncPayloadBytes(withoutDefaults) -
		JSON.stringify(profileId).length -
		3; // key quotes + colon
	const state = normalizeProfilesState({
		...withoutDefaults,
		gameDefaults: { ['x'.repeat(keyLength)]: profileId },
	});
	expect(syncPayloadBytes(state)).toBe(SYNC_MAX_DECODED_BYTES);
	return state;
}

describe('readProfilesState', () => {
	it('reads the profiles key local-first and normalizes it', async () => {
		// Out-of-range numerics survive into local but must be clamped on read.
		const raw = normalizeProfilesState(undefined);
		raw.profiles[0].sensitivity = 999;
		localStore.profiles = raw;
		const { initializeProfilesState } = await loadStorage();
		const state = await initializeProfilesState();
		expect(state.profiles[0].sensitivity).toBe(0.09); // clamped
		expect(syncStore.profiles).toBeUndefined(); // local hit: sync untouched
	});

	it('treats alphabetically key-sorted local records (Chrome base::Value::Dict) as already canonical without writing', async () => {
		const sortKeys = (v: unknown): unknown => {
			if (Array.isArray(v)) return v.map(sortKeys);
			if (v && typeof v === 'object') {
				const out: Record<string, unknown> = {};
				for (const k of Object.keys(v as Record<string, unknown>).sort()) {
					out[k] = sortKeys((v as Record<string, unknown>)[k]);
				}
				return out;
			}
			return v;
		};
		const canonical = normalizeProfilesState(undefined);
		localStore.profiles = sortKeys(canonical);
		const local = chrome.storage.local as unknown as {
			set: (items: Store, cb?: () => void) => void;
		};
		const setSpy = vi.spyOn(local, 'set');

		const { initializeProfilesState } = await loadStorage();
		const state = await initializeProfilesState();
		expect(state).toEqual(canonical);
		expect(setSpy).not.toHaveBeenCalled();
		await flushSyncBackup();
		expect(syncOperations).toEqual([]);
	});

	it('recovers sync state into local, then refreshes stripped sync backup', async () => {
		const raw = normalizeProfilesState(undefined);
		raw.globals.enabled = false;
		raw.seenGames = { GAME1: { name: 'Halo', slug: 'halo', lastSeen: 1 } };
		syncStore.profiles = raw;
		const { initializeProfilesState } = await loadStorage();
		const state = await initializeProfilesState();
		expect(state.globals.enabled).toBe(false);
		// Recovered local authority keeps registry data.
		expect((localStore.profiles as ProfilesState).seenGames).toEqual(raw.seenGames);
		await flushSyncBackup();
		// Refreshed backup remains bounded after verified local recovery.
		expect(readChunkedSyncState().seenGames).toEqual({});
		expect(syncStore.profiles).toBeUndefined();
	});

	it('migrates a valid revisionless monolith to revision 0', async () => {
		const current = normalizeProfilesState(undefined);
		current.globals.locale = 'ja';
		const { revision: _revision, ...legacy } = current;
		syncStore.profiles = legacy;
		const { initializeProfilesState } = await loadStorage();
		await expect(initializeProfilesState()).resolves.toMatchObject({
			revision: 0,
			globals: { locale: 'ja' },
		});
		expect((localStore.profiles as ProfilesState).revision).toBe(0);
	});

	it('recovers a frozen v1.1.0 chunked Sync backup (no verticalScale/rawMouseInput) and migrates to v2 once', async () => {
		const v1Backup = {
			version: 1,
			revision: 4,
			profiles: [
				{
					id: 'p_v1',
					name: 'Default',
					bindings: DEFAULT_CONFIG.bindings,
					sensitivity: 0.0144,
					smoothing: 0.12,
					aimMin: 0.12,
					aimCurve: 0.75,
					invertY: false,
					lockPointerOnClick: true,
					mouseLStickInput: null,
					mouseLStickMode: 'hold',
					createdAt: 1700000000000,
					updatedAt: 1700000000000,
				},
			],
			globalDefaultProfileId: 'p_v1',
			gameDefaults: {},
			seenGames: {},
			globals: {
				enabled: true,
				locale: 'en',
				toggleCombo: DEFAULT_CONFIG.toggleCombo,
				helpCombo: DEFAULT_CONFIG.helpCombo,
			},
		};
		const json = JSON.stringify(v1Backup);
		const byteLength = Buffer.byteLength(json, 'utf8');
		syncStore[`${SYNC_CHUNK_PREFIX}v1gen:0`] = Buffer.from(json, 'utf8').toString('base64');
		syncStore[SYNC_INDEX_KEY] = {
			format: 1,
			generation: 'v1gen',
			chunkCount: 1,
			byteLength,
			revision: 4,
		};

		const { initializeProfilesState } = await loadStorage();
		const first = await initializeProfilesState();
		expect(first.version).toBe(2);
		expect(first.revision).toBe(4);
		expect(first.profiles[0].smoothing).toBeCloseTo(0.38, 10);
		expect(first.profiles[0].verticalScale).toBe(1);
		expect(first.profiles[0].rawMouseInput).toBe(false);

		const second = await initializeProfilesState();
		expect(second.profiles[0].smoothing).toBeCloseTo(0.38, 10);
	});

	it('recovers a frozen v1.0.x monolith Sync backup without revision and migrates to v2 once', async () => {
		syncStore.profiles = {
			version: 1,
			profiles: [
				{
					id: 'p_v1_mono',
					name: 'Default',
					bindings: DEFAULT_CONFIG.bindings,
					sensitivity: 0.018,
					smoothing: 0.12,
					aimMin: 0.12,
					aimCurve: 0.75,
					invertY: false,
					lockPointerOnClick: true,
					mouseLStickInput: null,
					mouseLStickMode: 'hold',
					createdAt: 1700000000000,
					updatedAt: 1700000000000,
				},
			],
			globalDefaultProfileId: 'p_v1_mono',
			gameDefaults: {},
			seenGames: {},
			globals: {
				enabled: true,
				locale: 'en',
				toggleCombo: DEFAULT_CONFIG.toggleCombo,
				helpCombo: DEFAULT_CONFIG.helpCombo,
			},
		};

		const { initializeProfilesState } = await loadStorage();
		const state = await initializeProfilesState();
		expect(state.version).toBe(2);
		expect(state.revision).toBe(0);
		expect(state.profiles[0].smoothing).toBeCloseTo(0.38, 10);
		expect(state.profiles[0].verticalScale).toBe(1);
		expect(state.profiles[0].rawMouseInput).toBe(false);
	});

	it.each([
		'not a ProfilesState',
		{},
		{ version: 1, profiles: [] },
		{ version: 1, profiles: [{}], globalDefaultProfileId: 'missing', gameDefaults: {} },
	])('fails closed for malformed monolithic Sync value %#', async (malformed) => {
		syncStore.profiles = malformed;
		const { initializeProfilesState } = await loadStorage();
		await expect(initializeProfilesState()).rejects.toThrow('incomplete or corrupt');
		expect(localStore.profiles).toBeUndefined();
		expect(syncStore.profiles).toBe(malformed);
	});

	it.each([
		{ format: 1, generation: 'oversized-count', chunkCount: 7, byteLength: 0, revision: 0 },
		{ format: 1, generation: 'oversized-bytes', chunkCount: 1, byteLength: 24_577, revision: 0 },
	])('rejects Sync index metadata outside conservative quota bounds', async (index) => {
		syncStore[SYNC_INDEX_KEY] = index;
		const { initializeProfilesState } = await loadStorage();
		await expect(initializeProfilesState()).rejects.toThrow('incomplete or corrupt');
		expect(localStore.profiles).toBeUndefined();
		expect(syncStore[SYNC_INDEX_KEY]).toEqual(index);
	});

	it('rejects sync exceptions instead of treating failure as absent', async () => {
		const originalGet = chrome.storage.sync.get;
		chrome.storage.sync.get = () => {
			throw new Error('sync offline');
		};
		const { initializeProfilesState } = await loadStorage();
		await expect(initializeProfilesState()).rejects.toThrow('sync offline');
		chrome.storage.sync.get = originalGet;
	});

	it('persists one canonical repair, refreshes its backup, and never repairs again', async () => {
		localStore.profiles = {
			profiles: [
				{ id: 'duplicate', name: 'One', createdAt: 'bad', updatedAt: null },
				{ id: 'duplicate', name: 'Two', createdAt: Infinity, updatedAt: {} },
			],
			seenGames: { GAME1: { name: 'Halo', slug: 'halo', lastSeen: 1 } },
		};
		const local = chrome.storage.local as unknown as {
			set: (items: Store, cb?: () => void) => void;
		};
		const originalSet = local.set;
		const set = vi.fn(originalSet);
		local.set = set;
		const { initializeProfilesState } = await loadStorage();
		const first = await initializeProfilesState();
		const persisted = structuredClone(localStore.profiles);
		expect(set).toHaveBeenCalledTimes(1);

		const second = await initializeProfilesState();
		expect(set).toHaveBeenCalledTimes(1);
		expect(new Set(first.profiles.map((p) => p.id)).size).toBe(2);
		expect(second).toEqual(first);
		expect(localStore.profiles).toEqual(persisted);
		await flushSyncBackup();
		expect(readChunkedSyncState().seenGames).toEqual({});
	});

	it('migrates a legacy config key, persists profiles, and removes the legacy key from both areas', async () => {
		localStore.config = { ...DEFAULT_CONFIG, sensitivity: 0.02 };
		syncStore.config = { ...DEFAULT_CONFIG, sensitivity: 0.02 };
		const { initializeProfilesState } = await loadStorage();
		const state = await initializeProfilesState();

		// One Default profile carrying the migrated per-profile fields.
		expect(state.profiles).toHaveLength(1);
		expect(state.profiles[0].name).toBe('Default');
		expect(state.profiles[0].sensitivity).toBeCloseTo(0.02);

		// Persisted under the new key in local immediately.
		expect(localStore.profiles).toBeDefined();
		// Legacy key gone from BOTH areas.
		expect('config' in localStore).toBe(false);
		expect('config' in syncStore).toBe(false);

		// Debounced chunked Sync backup lands at 400ms.
		await flushSyncBackup();
		expect(syncStore[SYNC_INDEX_KEY]).toBeDefined();
		expect(syncStore.profiles).toBeUndefined();
	});

	it('retains legacy config when verified local profiles persistence fails', async () => {
		const legacy = { ...DEFAULT_CONFIG, sensitivity: 0.02 };
		localStore.config = legacy;
		syncStore.config = legacy;
		const local = chrome.storage.local as unknown as {
			set: (items: Store, cb?: () => void) => void;
		};
		const originalSet = local.set;
		local.set = (_items, cb) => {
			// Chrome reports a failed set before committing destination data.
			lastErrorMessage = 'disk full';
			cb?.();
			lastErrorMessage = undefined;
		};
		const { initializeProfilesState } = await loadStorage();
		await expect(initializeProfilesState()).rejects.toThrow('disk full');
		expect(localStore.config).toEqual(legacy);
		expect(syncStore.config).toEqual(legacy);
		expect(localStore.profiles).toBeUndefined();
		await vi.advanceTimersByTimeAsync(400);
		expect(syncStore.profiles).toBeUndefined();
		local.set = originalSet;
	});

	it('seeds one Default profile and the locale from chrome.i18n on true first run', async () => {
		(globalThis as unknown as { chrome: typeof chrome }).chrome.i18n = {
			getUILanguage: vi.fn(() => 'pt-PT'),
		} as unknown as typeof chrome.i18n;

		const { initializeProfilesState } = await loadStorage();
		const seeded = await initializeProfilesState();
		expect(seeded.profiles).toHaveLength(1);
		expect(seeded.profiles[0].name).toBe('Default');
		expect(seeded.globals.locale).toBe('pt-BR');
		expect((localStore.profiles as ProfilesState).globals.locale).toBe('pt-BR');
	});

	it('returns a normalized Default with base locale when nothing stored and chrome.i18n is absent', async () => {
		const { initializeProfilesState } = await loadStorage();
		const state = await initializeProfilesState();
		expect(state.profiles).toHaveLength(1);
		expect(state.globals.locale).toBe(DEFAULT_CONFIG.locale);
	});

	it('treats uncommitted orphan Sync chunks without index or monolith as absent without deleting them', async () => {
		syncStore[`${SYNC_CHUNK_PREFIX}orphan-gen:0`] = 'orphan-chunk-data';
		const { initializeProfilesState } = await loadStorage();
		const state = await initializeProfilesState();
		expect(state.profiles).toHaveLength(1);
		expect(localStore.profiles).toEqual(state);
		expect(syncStore[`${SYNC_CHUNK_PREFIX}orphan-gen:0`]).toBe('orphan-chunk-data');
	});
});

describe('writeProfilesState', () => {
	it('writes local immediately, then publishes chunks before index', async () => {
		const { writeProfilesState } = await loadStorage();
		const state = normalizeProfilesState(undefined);
		state.globals.enabled = false;
		await writeProfilesState(state);
		expect((localStore.profiles as ProfilesState).globals.enabled).toBe(false);
		expect(syncStore[SYNC_INDEX_KEY]).toBeUndefined();
		await flushSyncBackup();
		const indexAt = syncOperations.findIndex((operation) => operation === `set:${SYNC_INDEX_KEY}`);
		const finalChunkAt = Math.max(
			...syncOperations.map((operation, index) =>
				operation.startsWith(`set:${SYNC_CHUNK_PREFIX}`) ? index : -1,
			),
		);
		expect(indexAt).toBeGreaterThan(finalChunkAt);
		expect(readChunkedSyncState().globals.enabled).toBe(false);
	});

	it('rejects chrome.runtime.lastError from local writes', async () => {
		const local = chrome.storage.local as unknown as {
			set: (items: Store, cb?: () => void) => void;
		};
		const originalSet = local.set;
		local.set = (items, cb) => {
			lastErrorMessage = 'quota exceeded';
			originalSet(items, cb);
			lastErrorMessage = undefined;
		};
		const { writeProfilesState } = await loadStorage();
		await expect(writeProfilesState(normalizeProfilesState(undefined))).rejects.toThrow(
			'quota exceeded',
		);
		local.set = originalSet;
	});

	it('coalesces rapid writes into one chunked sync backup', async () => {
		const { writeProfilesState } = await loadStorage();
		const base = normalizeProfilesState(undefined);
		await writeProfilesState({ ...base, globals: { ...base.globals, locale: 'de' } });
		await writeProfilesState({ ...base, globals: { ...base.globals, locale: 'es' } });
		await writeProfilesState({ ...base, globals: { ...base.globals, locale: 'fr' } });
		await flushSyncBackup();
		expect(
			syncOperations.filter((operation) => operation === `set:${SYNC_INDEX_KEY}`),
		).toHaveLength(1);
		expect(readChunkedSyncState().globals.locale).toBe('fr');
	});

	it('uses multiple safely-sized UTF-8/base64 chunks for large Unicode state', async () => {
		const { writeProfilesState } = await loadStorage();
		const base = normalizeProfilesState(undefined);
		const profileId = base.profiles[0].id;
		const state = normalizeProfilesState({
			...base,
			profiles: [{ ...base.profiles[0], name: '控制器'.repeat(13) }],
			gameDefaults: Object.fromEntries(
				Array.from({ length: 400 }, (_, index) => [`游戏-${index}-漢字`, profileId]),
			),
		});
		await writeProfilesState(state);
		await flushSyncBackup();
		const chunks = syncChunkKeys();
		expect(chunks.length).toBeGreaterThan(1);
		for (const key of chunks) {
			const bytes = new TextEncoder().encode(JSON.stringify({ [key]: syncStore[key] })).byteLength;
			expect(bytes).toBeLessThan(8192);
		}
		expect(readChunkedSyncState().profiles[0].name).toBe('控制器'.repeat(13));
	});

	it('allows two maximum-size generations within Chrome Sync total quota, then removes predecessor', async () => {
		syncQuotaBytes = CHROME_SYNC_TOTAL_BYTES;
		const { writeProfilesState } = await loadStorage();
		await writeProfilesState(maxSyncPayloadState('de'));
		await flushSyncBackup();
		const oldChunks = syncChunkKeys();
		const sync = chrome.storage.sync as unknown as {
			set: (items: Store, cb?: () => void) => void;
		};
		const originalSet = sync.set;
		let coexistenceBytes = 0;
		sync.set = (items, cb) => {
			originalSet(items, cb);
			if (Object.hasOwn(items, SYNC_INDEX_KEY)) coexistenceBytes = storageBytes(syncStore);
		};

		await writeProfilesState(maxSyncPayloadState('fr'));
		await flushSyncBackup();
		sync.set = originalSet;

		expect(coexistenceBytes).toBeGreaterThan(2 * SYNC_MAX_DECODED_BYTES);
		expect(coexistenceBytes).toBeLessThanOrEqual(CHROME_SYNC_TOTAL_BYTES);
		for (const key of oldChunks) expect(syncStore[key]).toBeUndefined();
		expect(readChunkedSyncState().globals.locale).toBe('fr');
	});

	it('skips oversized Sync backup while preserving local authority and reporting ceiling', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const { writeProfilesState } = await loadStorage();
		const state = maxSyncPayloadState('de');
		state.gameDefaults['too-large'] = state.profiles[0].id;
		await writeProfilesState(state);
		await flushSyncBackup();

		expect(localStore.profiles).toEqual(normalizeProfilesState(state));
		expect(syncStore[SYNC_INDEX_KEY]).toBeUndefined();
		expect(syncChunkKeys()).toEqual([]);
		expect(error).toHaveBeenCalledWith(
			'padmonk: profiles sync backup failed:',
			expect.objectContaining({
				message:
					'padmonk: profiles Sync backup unavailable: payload exceeds 24576-byte decoded ceiling; local state remains safe',
			}),
		);
	});

	it('strips seenGames from backup but keeps it in local', async () => {
		const { writeProfilesState } = await loadStorage();
		const base = normalizeProfilesState(undefined);
		const state: ProfilesState = {
			...base,
			seenGames: { GAME1: { name: 'Halo', slug: 'halo', lastSeen: 1 } },
		};
		await writeProfilesState(state);
		expect((localStore.profiles as ProfilesState).seenGames).toEqual(state.seenGames);
		await flushSyncBackup();
		expect(readChunkedSyncState().seenGames).toEqual({});
	});

	it('cleans own uncommitted chunks after chunk or index publication failure', async () => {
		const { writeProfilesState } = await loadStorage();
		const base = maxSyncPayloadState('de');
		await writeProfilesState(base);
		await flushSyncBackup();
		const oldIndex = structuredClone(syncStore[SYNC_INDEX_KEY]);
		const oldChunks = syncChunkKeys();
		const sync = chrome.storage.sync as unknown as {
			set: (items: Store, cb?: () => void) => void;
		};
		const originalSet = sync.set;
		const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

		for (const failureKey of [SYNC_CHUNK_PREFIX, SYNC_INDEX_KEY]) {
			sync.set = (items, cb) => {
				if (Object.keys(items).some((key) => key.startsWith(failureKey))) {
					lastErrorMessage = 'sync interrupted';
					cb?.();
					lastErrorMessage = undefined;
					return;
				}
				originalSet(items, cb);
			};
			await writeProfilesState(maxSyncPayloadState('fr'));
			await flushSyncBackup();
			expect(syncStore[SYNC_INDEX_KEY]).toEqual(oldIndex);
			expect(syncChunkKeys()).toEqual(oldChunks);
			localStore = {};
			vi.resetModules();
			const { initializeProfilesState } = await loadStorage();
			await expect(initializeProfilesState()).resolves.toMatchObject({
				globals: { locale: 'de' },
			});
		}
		sync.set = originalSet;
		expect(error).toHaveBeenCalled();
	});

	it('never removes another device uncommitted chunks while cleaning failed own generation', async () => {
		const { writeProfilesState } = await loadStorage();
		const base = maxSyncPayloadState('de');
		await writeProfilesState(base);
		await flushSyncBackup();
		const oldChunks = syncChunkKeys();
		const sync = chrome.storage.sync as unknown as {
			set: (items: Store, cb?: () => void) => void;
		};
		const originalSet = sync.set;
		let bChunks: string[] = [];
		sync.set = (items, cb) => {
			if (!Object.keys(items).some((key) => key.startsWith(SYNC_CHUNK_PREFIX))) {
				originalSet(items, cb);
				return;
			}
			// Device B lands its in-progress chunks, then A's batched chunk write fails.
			const index = syncStore[SYNC_INDEX_KEY];
			bChunks = putChunkedGeneration('device-b-in-progress', maxSyncPayloadState('it'));
			syncStore[SYNC_INDEX_KEY] = index;
			lastErrorMessage = 'sync interrupted';
			cb?.();
			lastErrorMessage = undefined;
		};
		const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		await writeProfilesState(maxSyncPayloadState('fr'));
		await flushSyncBackup();
		sync.set = originalSet;

		for (const key of oldChunks) expect(syncStore[key]).toBeDefined();
		for (const key of bChunks) expect(syncStore[key]).toBeDefined();
		expect(syncChunkKeys()).toHaveLength(oldChunks.length + bChunks.length);
		expect(error).toHaveBeenCalled();
	});

	it('recovers sync-only chunked state, rejects corrupt chunks, and falls back to legacy monolith', async () => {
		const { writeProfilesState } = await loadStorage();
		const state = normalizeProfilesState(undefined);
		state.globals.locale = 'ja';
		await writeProfilesState(state);
		await flushSyncBackup();
		localStore = {};
		vi.resetModules();
		let storage = await loadStorage();
		await expect(storage.initializeProfilesState()).resolves.toMatchObject({
			globals: { locale: 'ja' },
		});
		await flushSyncBackup();

		const missing = syncChunkKeys()[0];
		delete syncStore[missing];
		localStore = {};
		vi.resetModules();
		storage = await loadStorage();
		await expect(storage.initializeProfilesState()).rejects.toThrow('incomplete or corrupt');

		syncStore[missing] = 'not valid base64';
		localStore = {};
		vi.resetModules();
		storage = await loadStorage();
		await expect(storage.initializeProfilesState()).rejects.toThrow('incomplete or corrupt');

		syncStore = { profiles: { ...state, globals: { ...state.globals, locale: 'it' } } };
		localStore = {};
		vi.resetModules();
		storage = await loadStorage();
		await expect(storage.initializeProfilesState()).resolves.toMatchObject({
			globals: { locale: 'it' },
		});
		await flushSyncBackup();
		expect(syncStore.profiles).toBeUndefined();
		expect(syncStore[SYNC_INDEX_KEY]).toBeDefined();
	});

	it('cleans only previous indexed generation after successful publish', async () => {
		const { writeProfilesState } = await loadStorage();
		const base = normalizeProfilesState(undefined);
		await writeProfilesState({ ...base, globals: { ...base.globals, locale: 'de' } });
		await flushSyncBackup();
		const oldChunks = syncChunkKeys();
		await writeProfilesState({ ...base, globals: { ...base.globals, locale: 'fr' } });
		await flushSyncBackup();
		for (const key of oldChunks) expect(syncStore[key]).toBeUndefined();
		expect(readChunkedSyncState().globals.locale).toBe('fr');
	});

	it('never deletes B published chunks when B wins between A index and cleanup', async () => {
		const { writeProfilesState } = await loadStorage();
		const base = normalizeProfilesState(undefined);
		await writeProfilesState({ ...base, globals: { ...base.globals, locale: 'de' } });
		await flushSyncBackup();

		const bState = normalizeProfilesState({ ...base, globals: { ...base.globals, locale: 'it' } });
		const sync = chrome.storage.sync as unknown as {
			set: (items: Store, cb?: () => void) => void;
		};
		const originalSet = sync.set;
		let interleaved = false;
		let bChunks: string[] = [];
		sync.set = (items, cb) => {
			originalSet(items, cb);
			if (Object.hasOwn(items, SYNC_INDEX_KEY) && !interleaved) {
				interleaved = true;
				bChunks = putChunkedGeneration('device-b-published', bState);
			}
		};

		await writeProfilesState({ ...base, globals: { ...base.globals, locale: 'fr' } });
		await flushSyncBackup();
		sync.set = originalSet;

		expect(interleaved).toBe(true);
		for (const key of bChunks) expect(syncStore[key]).toBeDefined();
		expect(readChunkedSyncState().globals.locale).toBe('it');
	});

	it('never deletes B in-progress chunks after A successful cleanup recheck', async () => {
		const { writeProfilesState } = await loadStorage();
		const base = normalizeProfilesState(undefined);
		await writeProfilesState({ ...base, globals: { ...base.globals, locale: 'de' } });
		await flushSyncBackup();

		const bState = normalizeProfilesState({ ...base, globals: { ...base.globals, locale: 'es' } });
		const sync = chrome.storage.sync as unknown as {
			set: (items: Store, cb?: () => void) => void;
		};
		const originalSet = sync.set;
		let interleaved = false;
		let bChunks: string[] = [];
		sync.set = (items, cb) => {
			originalSet(items, cb);
			if (Object.hasOwn(items, SYNC_INDEX_KEY) && !interleaved) {
				interleaved = true;
				const index = syncStore[SYNC_INDEX_KEY];
				bChunks = putChunkedGeneration('device-b-in-progress', bState);
				syncStore[SYNC_INDEX_KEY] = index;
			}
		};

		await writeProfilesState({ ...base, globals: { ...base.globals, locale: 'fr' } });
		await flushSyncBackup();
		sync.set = originalSet;

		expect(interleaved).toBe(true);
		for (const key of bChunks) expect(syncStore[key]).toBeDefined();
		expect(readChunkedSyncState().globals.locale).toBe('fr');
	});
});

describe('v2 Sync hardening', () => {
	it('publishes every chunk in one batched Sync write followed by one index write', async () => {
		const { writeProfilesState } = await loadStorage();
		await writeProfilesState(maxSyncPayloadState('de'));
		await flushSyncBackup();
		const sets = syncOperations.filter((operation) => operation.startsWith('set:'));
		expect(sets).toHaveLength(2);
		expect(sets[0].split(',').length).toBeGreaterThan(1);
		expect(sets[0].startsWith(`set:${SYNC_CHUNK_PREFIX}`)).toBe(true);
		expect(sets[1]).toBe(`set:${SYNC_INDEX_KEY}`);
	});

	it('marks a pending backup atomically with local state and clears it after Sync lands', async () => {
		const { writeProfilesState, SYNC_PENDING_KEY } = await loadStorage();
		const state = normalizeProfilesState({ revision: 5 });
		await writeProfilesState(state);
		expect(localStore[SYNC_PENDING_KEY]).toBe(5);
		await flushSyncBackup();
		expect(localStore[SYNC_PENDING_KEY]).toBeUndefined();
	});

	it('reconciles a backup a killed worker never finished on next startup', async () => {
		const { SYNC_PENDING_KEY } = await loadStorage();
		localStore.profiles = normalizeProfilesState({ revision: 7, globals: { locale: 'ja' } });
		localStore[SYNC_PENDING_KEY] = 7;
		vi.resetModules();
		const { initializeProfilesState } = await loadStorage();
		await initializeProfilesState();
		expect(syncStore[SYNC_INDEX_KEY]).toBeUndefined();
		await flushSyncBackup();
		expect(readChunkedSyncState().globals.locale).toBe('ja');
		expect(localStore[SYNC_PENDING_KEY]).toBeUndefined();
	});

	it('garbage-collects abandoned old generations but never young or foreign ones', async () => {
		const stale = `${(Date.now() - 2 * 24 * 60 * 60 * 1000).toString(36)}-dead`;
		// An hour "old" may just be another device's skewed clock: never collected.
		const young = `${(Date.now() - 60 * 60 * 1000).toString(36)}-live`;
		syncStore[`${SYNC_CHUNK_PREFIX}${stale}:0`] = 'old';
		syncStore[`${SYNC_CHUNK_PREFIX}${young}:0`] = 'in-flight';
		syncStore[`${SYNC_CHUNK_PREFIX}device-b-in-progress:0`] = 'foreign';
		const { writeProfilesState } = await loadStorage();
		await writeProfilesState(normalizeProfilesState(undefined));
		await flushSyncBackup();
		expect(syncStore[`${SYNC_CHUNK_PREFIX}${stale}:0`]).toBeUndefined();
		expect(syncStore[`${SYNC_CHUNK_PREFIX}${young}:0`]).toBe('in-flight');
		expect(syncStore[`${SYNC_CHUNK_PREFIX}device-b-in-progress:0`]).toBe('foreign');
	});

	it('fails closed on an index whose generation exceeds the length budget', async () => {
		const state = normalizeProfilesState({ globals: { locale: 'fr' } });
		putChunkedGeneration('a'.repeat(33), state);
		const { initializeProfilesState } = await loadStorage();
		await expect(initializeProfilesState()).rejects.toThrow('incomplete or corrupt');
	});

	it('signals an explicit reset after key removal instead of trusting revision 0', async () => {
		const { onProfilesChanged } = await loadStorage();
		const seen: Array<[number, boolean]> = [];
		const off = onProfilesChanged((state, info) => seen.push([state.revision, info.reset]));
		chrome.storage.local.set({ profiles: normalizeProfilesState({ revision: 9 }) });
		// A stale revision-0 value without a preceding wipe is rejected.
		chrome.storage.local.set({ profiles: normalizeProfilesState({ revision: 0 }) });
		chrome.storage.local.remove('profiles');
		chrome.storage.local.set({ profiles: normalizeProfilesState({ revision: 0 }) });
		chrome.storage.local.set({ profiles: normalizeProfilesState({ revision: 1 }) });
		expect(seen).toEqual([
			[9, false],
			[0, true],
			[1, false],
		]);
		off();
	});

	it('isAuthorityAdvance never lets a stale revision-0 read beat committed state', async () => {
		const { isAuthorityAdvance } = await loadStorage();
		const committed = normalizeProfilesState({ revision: 1 });
		expect(isAuthorityAdvance(committed, normalizeProfilesState({ revision: 0 }))).toBe(false);
		expect(isAuthorityAdvance(null, normalizeProfilesState({ revision: 0 }))).toBe(true);
		expect(isAuthorityAdvance(committed, normalizeProfilesState({ revision: 1 }))).toBe(true);
	});

	it('clears a mismatched stale pending marker after one reconciliation upload', async () => {
		const { SYNC_PENDING_KEY } = await loadStorage();
		localStore.profiles = normalizeProfilesState({ revision: 7 });
		localStore[SYNC_PENDING_KEY] = 3;
		vi.resetModules();
		const { initializeProfilesState } = await loadStorage();
		await initializeProfilesState();
		await flushSyncBackup();
		expect(syncStore[SYNC_INDEX_KEY]).toBeDefined();
		expect(localStore[SYNC_PENDING_KEY]).toBeUndefined();
	});

	it('first-run seed drops any stale pending marker and keeps legacy Sync key cleanup gated', async () => {
		const { SYNC_PENDING_KEY } = await loadStorage();
		localStore[SYNC_PENDING_KEY] = 4;
		vi.resetModules();
		const { initializeProfilesState, writeProfilesState } = await loadStorage();
		await initializeProfilesState();
		expect(localStore[SYNC_PENDING_KEY]).toBeUndefined();
		syncOperations = [];
		await writeProfilesState(normalizeProfilesState(undefined));
		await flushSyncBackup();
		expect(syncOperations.some((op) => op.startsWith('remove:') && op.includes('profiles,'))).toBe(
			false,
		);
		expect(syncOperations.some((op) => op === 'remove:profiles')).toBe(false);
	});
});

describe('onProfilesChanged', () => {
	it('ignores sync backup events so stripped seenGames never reach live consumers', async () => {
		const { onProfilesChanged } = await loadStorage();
		const seen: ProfilesState[] = [];
		const off = onProfilesChanged((state) => seen.push(state));
		const full = normalizeProfilesState({
			seenGames: { GAME1: { name: 'Halo', slug: 'halo', lastSeen: 1 } },
		});
		const stripped = { ...full, seenGames: {} };

		chrome.storage.sync.set({ profiles: stripped });
		expect(seen).toEqual([]);
		chrome.storage.local.set({ profiles: full });
		expect(seen).toHaveLength(1);
		expect(seen[0].seenGames).toEqual(full.seenGames);
		off();
	});

	it('ignores delayed lower-revision local events while accepting newer authority', async () => {
		const { onProfilesChanged } = await loadStorage();
		const seen: number[] = [];
		const off = onProfilesChanged((state) => seen.push(state.revision));
		const older = normalizeProfilesState({ revision: 2 });
		const newer = normalizeProfilesState({ revision: 3 });
		chrome.storage.local.set({ profiles: newer });
		chrome.storage.local.set({ profiles: older });
		chrome.storage.local.set({ profiles: { ...newer, revision: 4 } });
		expect(seen).toEqual([3, 4]);
		off();
	});

	it('normalizes the new value and supports unsubscribe', async () => {
		const { onProfilesChanged } = await loadStorage();
		const seen: ProfilesState[] = [];
		const off = onProfilesChanged((s) => seen.push(s));

		const raw = normalizeProfilesState(undefined);
		raw.profiles[0].sensitivity = 999; // out of range
		(globalThis as unknown as { chrome: typeof chrome }).chrome.storage.local.set({
			profiles: raw,
		});
		expect(seen).toHaveLength(1);
		expect(seen[0].profiles[0].sensitivity).toBe(0.09); // clamped

		off();
		(globalThis as unknown as { chrome: typeof chrome }).chrome.storage.local.set({
			profiles: raw,
		});
		expect(seen).toHaveLength(1); // no further callbacks after unsubscribe
	});
});
