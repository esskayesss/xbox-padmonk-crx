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
		remove(key: string, cb?: () => void) {
			delete store()[key];
			cb?.();
		},
	};
}

function installChrome(state: ProfilesState): void {
	localStore = { profiles: state };
	sessionSetAccessLevel = vi.fn(() => Promise.resolve());
	const syncStore: Store = {};
	const sessionStore: Store = {};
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
			onInstalled: { addListener: vi.fn() },
			onStartup: { addListener: vi.fn() },
			onMessage: {
				addListener: (listener: MessageListener) => {
					messageListener = listener;
				},
			},
			openOptionsPage: vi.fn(() => Promise.resolve()),
			getManifest: () => ({ version: '1.0.0' }),
			getURL: (path: string) => `chrome-extension://test/${path}`,
		},
		storage: {
			local,
			sync: makeImmediateArea(() => syncStore),
			session: {
				...makeImmediateArea(() => sessionStore),
				setAccessLevel: sessionSetAccessLevel,
			},
			onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
		},
		action: { setIcon: vi.fn(() => Promise.resolve()), setTitle: vi.fn(() => Promise.resolve()) },
		tabs: {
			onRemoved: { addListener: vi.fn() },
			create: vi.fn(() => Promise.resolve()),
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
	installChrome(normalizeProfilesState(undefined));
});

afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.resetModules();
});

describe('service-worker profiles mutation relay', () => {
	it('logs bounded session-access failure then retries successfully', async () => {
		sessionSetAccessLevel.mockRejectedValueOnce(new Error('not ready'));
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		await import('../src/background/service-worker');
		await flushMicrotasks();
		expect(sessionSetAccessLevel).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(250);
		await flushMicrotasks();
		expect(sessionSetAccessLevel).toHaveBeenCalledTimes(2);
		expect(warn).toHaveBeenCalledWith(
			'padmonk: setSessionAccessLevel failed (attempt 1):',
			expect.any(Error),
		);
		warn.mockRestore();
	});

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
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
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
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
		expect((localStore.profiles as ProfilesState).profiles[0]).toMatchObject({ sensitivity: 0.02 });
		expect((localStore.profiles as ProfilesState).profiles[0].bindings.KeyQ).toEqual({
			t: 'b',
			i: 0,
		});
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
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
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
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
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
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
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
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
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
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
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
			{ __padmonk: 'whoami' },
			{ id: 'test', tab: { id: 7 }, frameId: 3, url } as chrome.runtime.MessageSender,
			sendResponse,
		);
		expect(sendResponse).toHaveBeenCalledWith({ tabId: 7, frameId: 3 });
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
			{ __padmonk: 'whoami' },
			{ id: 'test', tab: { id: 7 }, frameId: 3, url } as chrome.runtime.MessageSender,
			sendResponse,
		);
		expect(sendResponse).toHaveBeenCalledWith({ tabId: null, frameId: null });
	});
});
