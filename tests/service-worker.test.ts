import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeProfilesState } from '../src/core/profiles';
import type { ProfilesState } from '../src/core/profiles';

type MessageListener = (
	message: unknown,
	sender: chrome.runtime.MessageSender,
	sendResponse: (response?: unknown) => void,
) => boolean | void;
type Store = Record<string, unknown>;

let localStore: Store;
let messageListener: MessageListener | undefined;
let finishLocalSet: (() => void) | undefined;
let sessionSetAccessLevel: ReturnType<typeof vi.fn>;
let installedListener: ((details: chrome.runtime.InstalledDetails) => void) | undefined;
let tabRemovedListener: ((tabId: number) => void) | undefined;
let sessionStore: Store;
let sessionGet: ReturnType<typeof vi.fn>;
let storageChangeListeners: Array<
	(changes: { [key: string]: chrome.storage.StorageChange }, area: chrome.storage.AreaName) => void
>;

const contentSender = {
	id: 'test',
	tab: { id: 7 },
	frameId: 0,
	url: 'https://play.xbox.com/stream/9NCJSXWZTP88/halo',
} as chrome.runtime.MessageSender;
const optionsSender = {
	id: 'test',
	url: 'chrome-extension://test/src/options/index.html#/settings',
} as chrome.runtime.MessageSender;

function makeImmediateArea(store: () => Store) {
	return {
		get(key: string, cb: (items: Store) => void) {
			const current = store();
			cb(key in current ? { [key]: current[key] } : {});
		},
		set(items: Store, cb?: () => void) {
			Object.assign(store(), items);
			cb?.();
		},
		remove(key: string | string[], cb?: () => void) {
			const s = store();
			for (const k of Array.isArray(key) ? key : [key]) delete s[k];
			cb?.();
		},
	};
}

function installChrome(state: ProfilesState): void {
	localStore = { profiles: state };
	sessionSetAccessLevel = vi.fn(() => Promise.resolve());
	const syncStore: Store = {};
	sessionStore = {};
	storageChangeListeners = [];
	tabRemovedListener = undefined;
	sessionGet = vi.fn((key: string | null, cb: (items: Store) => void) => {
		cb(
			key === null ? { ...sessionStore } : key in sessionStore ? { [key]: sessionStore[key] } : {},
		);
	});
	const local = makeImmediateArea(() => localStore);
	local.set = (items, cb) => {
		finishLocalSet = () => {
			Object.assign(localStore, items);
			cb?.();
		};
	};

	(globalThis as unknown as { chrome: unknown }).chrome = {
		runtime: {
			id: 'test',
			onInstalled: {
				addListener: (listener: (details: chrome.runtime.InstalledDetails) => void) => {
					installedListener = listener;
				},
			},
			onStartup: { addListener: vi.fn() },
			onMessage: {
				addListener: (listener: MessageListener) => {
					messageListener = listener;
				},
			},
			setUninstallURL: vi.fn(),
			openOptionsPage: vi.fn(() => Promise.resolve()),
			getManifest: () => ({ version: '1.0.0' }),
			getURL: (path: string) => `chrome-extension://test/${path}`,
		},
		storage: {
			local,
			sync: makeImmediateArea(() => syncStore),
			session: {
				...makeImmediateArea(() => sessionStore),
				get: sessionGet,
				setAccessLevel: sessionSetAccessLevel,
			},
			onChanged: {
				addListener: (
					listener: (
						changes: { [key: string]: chrome.storage.StorageChange },
						area: chrome.storage.AreaName,
					) => void,
				) => {
					storageChangeListeners.push(listener);
				},
				removeListener: vi.fn(),
			},
		},
		action: { setIcon: vi.fn(() => Promise.resolve()), setTitle: vi.fn(() => Promise.resolve()) },
		tabs: {
			onRemoved: {
				addListener: (listener: (tabId: number) => void) => {
					tabRemovedListener = listener;
				},
			},
			create: vi.fn((_options, callback?: (tab: { id: number }) => void) =>
				callback ? callback({ id: 41 }) : Promise.resolve({ id: 41 }),
			),
			update: vi.fn((_tabId, _options, callback: () => void) => callback()),
			remove: vi.fn((_tabId, callback: () => void) => callback()),
		},
	};
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

beforeEach(() => {
	vi.resetModules();
	vi.useFakeTimers();
	messageListener = undefined;
	finishLocalSet = undefined;
	installedListener = undefined;
	installChrome(normalizeProfilesState(undefined));
});

afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.resetModules();
});

describe('service-worker lifecycle', () => {
	it('sets the Padmonk uninstall survey URL on installation', async () => {
		await import('../src/background/service-worker');
		installedListener?.({ reason: 'install' } as chrome.runtime.InstalledDetails);
		expect(chrome.runtime.setUninstallURL).toHaveBeenCalledWith(
			'https://reviews.esskayesss.dev/uninstall/padmonk',
		);
	});
});

describe('service-worker profiles mutation relay', () => {
	it('rejects unauthorized import routes before storage writes', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const replacement = normalizeProfilesState({ globals: { enabled: false } });

		const keepChannelOpen = messageListener?.(
			{ __padmonk: 'profiles-import', state: replacement },
			{
				id: 'attacker',
				url: 'https://attacker.example/options.html',
				frameId: 0,
			} as chrome.runtime.MessageSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		expect(sendResponse).toHaveBeenCalledWith({ ok: false, error: 'Unauthorized profiles import' });
		expect(finishLocalSet).toBeUndefined();
		expect((localStore.profiles as ProfilesState).globals.enabled).toBe(true);
	});

	it.each([
		{
			frameId: 1,
			tab: { id: 7 },
			url: 'chrome-extension://test/src/options/index.html',
			id: 'test',
		},
		{ frameId: 0, url: 'chrome-extension://test/src/popup/index.html', id: 'test' },
		{ frameId: 0, url: 'chrome-extension://other/src/options/index.html', id: 'test' },
		{ frameId: 0, url: 'https://test/src/options/index.html', id: 'test' },
	])('rejects subframe/wrong pathname/origin Options sender %#', async (sender) => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		messageListener?.(
			{ __padmonk: 'profiles-import', state: normalizeProfilesState(undefined) },
			sender as chrome.runtime.MessageSender,
			sendResponse,
		);
		expect(sendResponse).toHaveBeenCalledWith({ ok: false, error: 'Unauthorized profiles import' });
		expect(finishLocalSet).toBeUndefined();
	});

	it.each([
		{
			// Chrome sets frameId only when tab is present; extension-page sender has neither.
			url: 'chrome-extension://test/src/options/index.html#/settings',
		},
		{ url: 'chrome-extension://test/src/options/index.html#/mapping' },
		{
			url: 'chrome-extension://test/src/options/index.html?source=popup#/mapping',
			tab: { id: 7 },
			frameId: 0,
		},
	])('accepts top-level Options hash route %# after persistence', async (sender) => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const replacement = normalizeProfilesState({ globals: { enabled: false } });

		const keepChannelOpen = messageListener?.(
			{ __padmonk: 'profiles-import', state: replacement },
			{
				id: 'test',
				documentId: 'options-document',
				...sender,
			} as chrome.runtime.MessageSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		expect(sendResponse).not.toHaveBeenCalled();
		finishLocalSet?.();
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
		expect((localStore.profiles as ProfilesState).globals.enabled).toBe(false);
	});

	it('relays one atomic profile save and ACKs only after its single persistence', async () => {
		const initial = localStore.profiles as ProfilesState;
		const profile = initial.profiles[0];
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();

		const keepChannelOpen = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: {
					type: 'save-profile',
					id: profile.id,
					patch: { sensitivity: 0.02 },
					delta: { KeyQ: { t: 'b', i: 0 } },
				},
			},
			optionsSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		expect(sendResponse).not.toHaveBeenCalled();
		finishLocalSet?.();
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
		expect((localStore.profiles as ProfilesState).profiles[0]).toMatchObject({ sensitivity: 0.02 });
		expect((localStore.profiles as ProfilesState).profiles[0].bindings.KeyQ).toEqual({
			t: 'b',
			i: 0,
		});
	});

	it('allows destructive game removal only from Options', async () => {
		const productId = '9N872NBW5XG5';
		const state = localStore.profiles as ProfilesState;
		state.seenGames[productId] = { name: 'Call of Duty', slug: 'call-of-duty', lastSeen: 1 };
		state.gameDefaults[productId] = state.profiles[0].id;
		await import('../src/background/service-worker');

		const accepted = vi.fn();
		messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: { type: 'remove-seen-game', productId },
			},
			optionsSender,
			accepted,
		);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		finishLocalSet?.();
		await flushMicrotasks();
		expect(accepted).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
		expect((localStore.profiles as ProfilesState).seenGames[productId]).toBeUndefined();
		expect((localStore.profiles as ProfilesState).gameDefaults[productId]).toBeUndefined();

		const command = {
			__padmonk: 'profiles-mutation',
			command: { type: 'remove-seen-game', productId },
		};
		for (const sender of [
			{ id: 'test', url: 'chrome-extension://test/src/popup/index.html' },
			contentSender,
			{ ...contentSender, frameId: 1 },
			{ id: 'attacker', url: 'https://attacker.example/' },
		]) {
			const rejected = vi.fn();
			messageListener?.(command, sender as chrome.runtime.MessageSender, rejected);
			expect(rejected).toHaveBeenCalledWith({
				ok: false,
				error: 'Unauthorized profiles mutation',
			});
		}
	});

	it('allows clear-all-game-defaults only from top-level Options', async () => {
		const state = localStore.profiles as ProfilesState;
		state.gameDefaults.GAME1 = state.profiles[0].id;
		await import('../src/background/service-worker');
		const command = {
			__padmonk: 'profiles-mutation',
			command: { type: 'clear-all-game-defaults' },
		};

		const accepted = vi.fn();
		messageListener?.(command, optionsSender, accepted);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		finishLocalSet?.();
		await flushMicrotasks();
		expect(accepted).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
		expect((localStore.profiles as ProfilesState).gameDefaults).toEqual({});

		for (const sender of [
			{ id: 'test', url: 'chrome-extension://test/src/popup/index.html' },
			contentSender,
			{ ...optionsSender, tab: { id: 7 }, frameId: 1 },
			{ id: 'attacker', url: 'https://attacker.example/' },
		]) {
			const rejected = vi.fn();
			messageListener?.(command, sender as chrome.runtime.MessageSender, rejected);
			expect(rejected).toHaveBeenCalledWith({
				ok: false,
				error: 'Unauthorized profiles mutation',
			});
		}
	});

	it('rejects hostile or cross-game content mutation routes before storage writes', async () => {
		await import('../src/background/service-worker');
		const profileId = (localStore.profiles as ProfilesState).profiles[0].id;
		const hostileResponse = vi.fn();
		const hostile = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: { type: 'update-globals', patch: { enabled: false } },
			},
			{
				id: 'test',
				tab: { id: 8 },
				frameId: 0,
				url: 'https://attacker.example/stream/9NCJSXWZTP88/halo',
			} as chrome.runtime.MessageSender,
			hostileResponse,
		);
		expect(hostile).toBe(true);
		expect(hostileResponse).toHaveBeenCalledWith({
			ok: false,
			error: 'Unauthorized profiles mutation',
		});

		const mismatchResponse = vi.fn();
		const mismatch = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: {
					type: 'set-game-default',
					productId: 'C17GQF31D617',
					profileId,
				},
			},
			contentSender,
			mismatchResponse,
		);
		expect(mismatch).toBe(true);
		expect(mismatchResponse).toHaveBeenCalledWith({
			ok: false,
			error: 'Unauthorized profiles mutation',
		});
		expect(finishLocalSet).toBeUndefined();
		expect((localStore.profiles as ProfilesState).globals.enabled).toBe(true);
	});

	it('authorizes observe-seen-game on declared legacy xbox/cloud/play launch route', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const launchUrl = 'https://www.xbox.com/en-US/xbox/cloud/play/launch/9N872NBW5XG5/call-of-duty';
		const keepChannelOpen = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: {
					type: 'observe-seen-game',
					productId: '9N872NBW5XG5',
					observation: { name: 'Call of Duty', touchLastSeen: true },
				},
			},
			{
				id: 'test',
				tab: { id: 7, url: launchUrl },
				frameId: 0,
				url: launchUrl,
			} as chrome.runtime.MessageSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		finishLocalSet?.();
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
		expect((localStore.profiles as ProfilesState).seenGames['9N872NBW5XG5']?.name).toBe(
			'Call of Duty',
		);
	});

	it('allows narrow aim patches from content bridge and rejects bindings/name patches', async () => {
		await import('../src/background/service-worker');
		const profileId = (localStore.profiles as ProfilesState).profiles[0].id;

		for (const badPatch of [
			{ name: 'Hijacked' },
			{ bindings: {} },
			{ lockPointerOnClick: false },
			{ mouseLStickInput: 'KeyV' },
		]) {
			const rejected = vi.fn();
			messageListener?.(
				{
					__padmonk: 'profiles-mutation',
					command: { type: 'update-profile', id: profileId, patch: badPatch },
				},
				contentSender,
				rejected,
			);
			expect(rejected).toHaveBeenCalledWith({
				ok: false,
				error: 'Unauthorized profiles mutation',
			});
		}

		const accepted = vi.fn();
		messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: {
					type: 'update-profile',
					id: profileId,
					patch: { sensitivity: 0.02, verticalScale: 1.5, invertY: true, rawMouseInput: true },
				},
			},
			contentSender,
			accepted,
		);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		finishLocalSet?.();
		await flushMicrotasks();
		expect(accepted).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
		expect((localStore.profiles as ProfilesState).profiles[0]).toMatchObject({
			sensitivity: 0.02,
			verticalScale: 1.5,
			invertY: true,
			rawMouseInput: true,
		});
	});

	it('accepts Fortnite metadata mutation when sender URL is the exact launch route', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const fortniteUrl = 'https://www.xbox.com/en-US/play/launch/fortnite/BT5P2X999VH2';
		const keepChannelOpen = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: {
					type: 'observe-seen-game',
					productId: 'BT5P2X999VH2',
					observation: { name: 'Fortnite', touchLastSeen: true },
				},
			},
			{
				id: 'test',
				tab: { id: 7, url: fortniteUrl },
				frameId: 0,
				url: fortniteUrl,
			} as chrome.runtime.MessageSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		finishLocalSet?.();
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
		expect((localStore.profiles as ProfilesState).seenGames.BT5P2X999VH2?.name).toBe('Fortnite');
	});

	it('falls back to a valid frame URL when top-tab URL metadata is malformed', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const fortniteUrl = 'https://www.xbox.com/en-US/play/launch/fortnite/BT5P2X999VH2';
		const keepChannelOpen = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: {
					type: 'observe-seen-game',
					productId: 'BT5P2X999VH2',
					observation: { name: 'Fortnite', touchLastSeen: true },
				},
			},
			{
				id: 'test',
				tab: { id: 7, url: 'not a valid URL' },
				frameId: 0,
				url: fortniteUrl,
			} as chrome.runtime.MessageSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		finishLocalSet?.();
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
	});

	it('uses current top-tab URL to authorize an Xbox SPA game mutation', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const keepChannelOpen = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: {
					type: 'observe-seen-game',
					productId: 'BT5P2X999VH2',
					observation: { name: 'Fortnite', touchLastSeen: true },
				},
			},
			{
				id: 'test',
				tab: {
					id: 7,
					url: 'https://www.xbox.com/en-US/play/launch/fortnite/BT5P2X999VH2',
				},
				frameId: 0,
				url: 'https://www.xbox.com/en-US/play',
			} as chrome.runtime.MessageSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		finishLocalSet?.();
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
	});

	it('denies a top frame whose live SPA route left every declared surface', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: { type: 'update-globals', patch: { enabled: false } },
			},
			{
				id: 'test',
				tab: {
					id: 7,
					url: 'https://www.xbox.com/en-US/games/store/fortnite/BT5P2X999VH2',
					status: 'complete',
				},
				frameId: 0,
				url: 'https://www.xbox.com/en-US/play',
			} as chrome.runtime.MessageSender,
			sendResponse,
		);
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith({
			ok: false,
			error: 'Unauthorized profiles mutation',
		});
		expect(finishLocalSet).toBeUndefined();

		const readResponse = vi.fn();
		messageListener?.(
			{ __padmonk: 'profiles-read' },
			{
				id: 'test',
				tab: {
					id: 7,
					url: 'https://www.xbox.com/en-US/games/store/fortnite/BT5P2X999VH2',
					status: 'complete',
				},
				frameId: 0,
				url: 'https://www.xbox.com/en-US/play',
			} as chrome.runtime.MessageSender,
			readResponse,
		);
		expect(readResponse).toHaveBeenCalledWith({ ok: false, error: 'Unauthorized profiles read' });

		const leavingResponse = vi.fn();
		messageListener?.(
			{ __padmonk: 'profiles-read' },
			{
				id: 'test',
				tab: {
					id: 7,
					url: 'https://www.xbox.com/en-US/games/store/fortnite/BT5P2X999VH2',
					pendingUrl: 'https://www.xbox.com/en-US/store',
					status: 'loading',
				},
				frameId: 0,
				url: 'https://www.xbox.com/en-US/play',
			} as chrome.runtime.MessageSender,
			leavingResponse,
		);
		expect(leavingResponse).toHaveBeenCalledWith({
			ok: false,
			error: 'Unauthorized profiles read',
		});
	});

	it.each([
		'chrome://newtab/',
		'about:blank',
		'https://login.live.com/oauth20_authorize.srf',
		'https://www.xbox.com/en-US',
	])(
		'accepts document_start PROFILES_READ on play.xbox.com with pre-commit tab.url %s',
		async (tabUrl) => {
			await import('../src/background/service-worker');
			const sendResponse = vi.fn();
			const keepChannelOpen = messageListener?.(
				{ __padmonk: 'profiles-read' },
				{
					id: 'test',
					tab: { id: 7, url: tabUrl },
					frameId: 0,
					url: 'https://play.xbox.com/',
				} as chrome.runtime.MessageSender,
				sendResponse,
			);
			expect(keepChannelOpen).toBe(true);
			await flushMicrotasks();
			expect(sendResponse).toHaveBeenCalledWith({ ok: true, state: localStore.profiles });
		},
	);

	it.each([
		{
			id: 7,
			url: 'https://www.xbox.com/en-US',
			status: 'loading',
		},
		{
			id: 7,
			url: 'https://www.xbox.com/en-US',
			pendingUrl: 'https://www.xbox.com/en-US/play',
			status: 'loading',
		},
	])('accepts same-origin navigation loading into declared surface %#', async (tab) => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const keepChannelOpen = messageListener?.(
			{ __padmonk: 'profiles-read' },
			{
				id: 'test',
				tab,
				frameId: 0,
				url: 'https://www.xbox.com/en-US/play',
			} as chrome.runtime.MessageSender,
			sendResponse,
		);
		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith({ ok: true, state: localStore.profiles });
	});

	it('answers open-options so MV3 sendMessage never rejects unhandled', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		expect(messageListener?.({ __padmonk: 'open-options' }, contentSender, sendResponse)).toBe(
			true,
		);
		await flushMicrotasks();
		expect(chrome.tabs.create).toHaveBeenCalledWith({
			url: 'chrome-extension://test/src/options/index.html',
			active: true,
		});
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
	});

	it('falls back to runtime.openOptionsPage when chrome.tabs.create rejects', async () => {
		(chrome.tabs.create as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
			new Error('Cannot create tab'),
		);
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		expect(messageListener?.({ __padmonk: 'open-options' }, contentSender, sendResponse)).toBe(
			true,
		);
		await flushMicrotasks();
		expect(chrome.tabs.create).toHaveBeenCalledOnce();
		expect(chrome.runtime.openOptionsPage).toHaveBeenCalledOnce();
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
	});

	it('returns committed state and changed=false for a no-op mutation', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const before = localStore.profiles as ProfilesState;
		messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: { type: 'clear-game-default', productId: 'C17GQF31D617' },
			},
			optionsSender,
			sendResponse,
		);
		await flushMicrotasks();
		expect(finishLocalSet).toBeUndefined();
		expect(sendResponse).toHaveBeenCalledWith({
			ok: true,
			state: expect.objectContaining({ revision: before.revision }),
			changed: false,
		});
	});

	it('does not lend the top-tab game context to a child frame', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const keepChannelOpen = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: {
					type: 'observe-seen-game',
					productId: 'BT5P2X999VH2',
					observation: { name: 'Fortnite', touchLastSeen: true },
				},
			},
			{
				id: 'test',
				tab: {
					id: 7,
					url: 'https://www.xbox.com/en-US/play/launch/fortnite/BT5P2X999VH2',
				},
				frameId: 3,
				url: 'https://www.xbox.com/en-US/play',
			} as chrome.runtime.MessageSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		expect(sendResponse).toHaveBeenCalledWith({
			ok: false,
			error: 'Unauthorized profiles mutation',
		});
		expect(finishLocalSet).toBeUndefined();
	});

	it('accepts a declared-surface content relay from a matched subframe', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const keepChannelOpen = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: { type: 'update-globals', patch: { enabled: false } },
			},
			{ ...contentSender, frameId: 3 } as chrome.runtime.MessageSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		finishLocalSet?.();
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
		expect((localStore.profiles as ProfilesState).globals.enabled).toBe(false);
	});

	it('returns literal true and responds only after mutation persistence finishes', async () => {
		await import('../src/background/service-worker');
		expect(messageListener).toBeTypeOf('function');

		const sendResponse = vi.fn();
		const keepChannelOpen = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: { type: 'update-globals', patch: { enabled: false } },
			},
			contentSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		expect(sendResponse).not.toHaveBeenCalled();

		finishLocalSet?.();
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
		expect((localStore.profiles as ProfilesState).globals.enabled).toBe(false);
	});

	it('returns queued durable authority only to authorized senders', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const keepChannelOpen = messageListener?.(
			{ __padmonk: 'profiles-read' },
			optionsSender,
			sendResponse,
		);
		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith({ ok: true, state: localStore.profiles });

		const popupResponse = vi.fn();
		const popupOpen = messageListener?.(
			{ __padmonk: 'profiles-read' },
			{
				id: 'test',
				frameId: 0,
				url: 'chrome-extension://test/src/popup/index.html',
			} as chrome.runtime.MessageSender,
			popupResponse,
		);
		expect(popupOpen).toBe(true);
		await flushMicrotasks();
		expect(popupResponse).toHaveBeenCalledWith({ ok: true, state: localStore.profiles });

		const subframePopupResponse = vi.fn();
		messageListener?.(
			{ __padmonk: 'profiles-read' },
			{
				id: 'test',
				frameId: 1,
				url: 'chrome-extension://test/src/popup/index.html',
			} as chrome.runtime.MessageSender,
			subframePopupResponse,
		);
		expect(subframePopupResponse).toHaveBeenCalledWith({
			ok: false,
			error: 'Unauthorized profiles read',
		});
	});

	it('rejects unauthorized durable authority reads', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		messageListener?.(
			{ __padmonk: 'profiles-read' },
			{ id: 'attacker', url: 'https://attacker.example/' } as chrome.runtime.MessageSender,
			sendResponse,
		);
		expect(sendResponse).toHaveBeenCalledWith({ ok: false, error: 'Unauthorized profiles read' });
	});

	it.each([
		'https://www.xbox.com/play',
		'https://www.xbox.com/en-US/play/launch/9NCJSXWZTP88/halo',
		'https://play.xbox.com/stream/9NCJSXWZTP88/halo',
		'https://www.gamepad-tester.com/',
		'https://gamepad-tester.com/',
		'https://hardwaretester.com/gamepad',
	])('accepts every declared Xbox/tester frame: %s', async (url) => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		messageListener?.(
			{ __padmonk: 'profiles-read' },
			{ id: 'test', tab: { id: 7 }, frameId: 3, url } as chrome.runtime.MessageSender,
			sendResponse,
		);
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
	});

	it.each([
		'https://www.xbox.com/store',
		'https://hardwaretester.com/',
		'https://attacker.example/gamepad',
		'http://gamepad-tester.com/',
	])('rejects undeclared content frame: %s', async (url) => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		messageListener?.(
			{ __padmonk: 'profiles-read' },
			{ id: 'test', tab: { id: 7 }, frameId: 3, url } as chrome.runtime.MessageSender,
			sendResponse,
		);
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith({ ok: false, error: 'Unauthorized profiles read' });
	});

	it.each(['', '1.', '.1', 'garbage'])(
		'treats malformed previous version %j as meaningful (fail open)',
		async (previousVersion) => {
			await import('../src/background/service-worker');
			(chrome.storage.local as unknown as { get: unknown }).get = vi.fn(async () => ({}));
			installedListener?.({ reason: 'update', previousVersion } as chrome.runtime.InstalledDetails);
			await flushMicrotasks();
			expect(chrome.tabs.create).toHaveBeenCalledOnce();
		},
	);

	it('ignores patch-only updates for what is new', async () => {
		await import('../src/background/service-worker');
		(chrome.storage.local as unknown as { get: unknown }).get = vi.fn(async () => ({}));
		installedListener?.({
			reason: 'update',
			previousVersion: '1.0.3',
		} as chrome.runtime.InstalledDetails);
		await flushMicrotasks();
		expect(chrome.tabs.create).not.toHaveBeenCalled();
	});

	it('never opens chrome.storage.session to content scripts or tracks tabs', async () => {
		await import('../src/background/service-worker');
		installedListener?.({
			reason: 'update',
			previousVersion: '1.0.0',
		} as chrome.runtime.InstalledDetails);
		await flushMicrotasks();
		expect(sessionSetAccessLevel).not.toHaveBeenCalled();
		expect(tabRemovedListener).toBeUndefined();
		const reply = vi.fn();
		expect(messageListener?.({ __padmonk: 'whoami' }, contentSender, reply)).toBeUndefined();
		expect(reply).not.toHaveBeenCalled();
	});
});
