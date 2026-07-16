import { describe, expect, it, vi } from 'vitest';
import { GameMetadataSession, type MetadataSample } from '../src/content/game-metadata-session';
import type { ExtractedGameMetadata, SsrGameMetadataRecord } from '../src/content/game-metadata';

const ID = '9N872NBW5XG5';
const NEXT_ID = 'EA16FC17B360';
const poster = 'https://store-images.s-microsoft.com/image/apps.1.2.recovery-poster.png';

type Job = { delay: number; id: number; callback: () => void };

function scheduler() {
	const jobs: Job[] = [];
	const cancelled = new Set<number>();
	let nextId = 1;
	return {
		schedule(callback: () => void, delay: number): number {
			const id = nextId++;
			jobs.push({ delay, id, callback });
			return id;
		},
		cancel(timer: unknown): void {
			cancelled.add(timer as number);
		},
		run(delay: number): void {
			for (const job of [...jobs]) {
				if (job.delay === delay && !cancelled.has(job.id)) job.callback();
			}
		},
	};
}

function response(url: string, body: BodyInit | null, init: ResponseInit = {}): Response {
	const value = new Response(body, init);
	Object.defineProperty(value, 'url', { value: url });
	return value;
}

function blank(): ExtractedGameMetadata {
	return { name: '', surface: 'play-preview', locale: undefined, image: null };
}

function hostOf(input: RequestInfo | URL): string {
	try {
		return new URL(String(input)).hostname;
	} catch {
		return '';
	}
}

function exactSsr(productId = ID): readonly SsrGameMetadataRecord[] {
	return [{ storeId: productId, productTitle: 'Recovered game', posterUrl: poster }];
}

function catalogPayload(productId = ID): string {
	return JSON.stringify({
		Products: [
			{
				ProductId: productId,
				LocalizedProperties: [
					{
						ProductTitle: 'Catalog game',
						Images: [{ ImagePurpose: 'Poster', Uri: poster, Width: 300, Height: 450 }],
					},
				],
			},
		],
	});
}

function recoverySession(options: {
	fetchRecovery: NonNullable<ConstructorParameters<typeof GameMetadataSession>[0]['fetchRecovery']>;
	parseSsrHtml?: (html: string) => readonly SsrGameMetadataRecord[];
	loadImage?: NonNullable<ConstructorParameters<typeof GameMetadataSession>[0]['loadImage']>;
	maxDurationMs?: number;
	now?: () => number;
}) {
	const clock = scheduler();
	const samples: MetadataSample[] = [];
	const completed: string[] = [];
	const session = new GameMetadataSession({
		document: { documentElement: null, body: null } as unknown as Document,
		buildDom: () => ({ title: '', h1Text: '', images: [], ogImage: '' }),
		extract: () => blank(),
		fetchRecovery: options.fetchRecovery,
		parseSsrHtml: options.parseSsrHtml,
		loadImage: options.loadImage ?? (() => ({ width: 300, height: 450 })),
		onSample: (sample) => {
			samples.push(sample);
			return true;
		},
		onComplete: (info) => completed.push(info.reason),
		fallbackDelaysMs: [10, 20],
		maxDurationMs: options.maxDurationMs ?? 1000,
		schedule: clock.schedule,
		cancel: clock.cancel,
		now: options.now ?? (() => 0),
		observe: () => ({ disconnect: () => undefined }),
	});
	return { session, clock, samples, completed };
}

function enter(session: GameMetadataSession, productId = ID, locale?: string): number {
	return session.enterRoute({
		pathname: `/products/${productId}/recovery-game`,
		productId,
		surface: 'play-preview',
		slug: 'recovery-game',
		locale,
	});
}

describe('GameMetadataSession recovery integration', () => {
	it('leaves first empty immediate sample local; fallback loads exact canonical SSR poster through barrier', async () => {
		const fetchRecovery = vi.fn(async (input: RequestInfo | URL) =>
			response(
				String(input),
				'<script id="__SSR_LOADER_DATA__" type="application/json">exact</script>',
				{
					headers: { 'content-type': 'text/html; charset=utf-8' },
				},
			),
		);
		let resolveImage: ((value: { width: number; height: number }) => void) | undefined;
		const loadImage = vi.fn(
			() =>
				new Promise<{ width: number; height: number }>((resolve) => {
					resolveImage = resolve;
				}),
		);
		const { session, clock, samples } = recoverySession({
			fetchRecovery,
			parseSsrHtml: (html) => (html.includes('exact') ? exactSsr() : []),
			loadImage,
		});
		enter(session);
		await session.whenIdle();
		expect(fetchRecovery).not.toHaveBeenCalled();
		expect(samples).toHaveLength(1);
		expect(samples[0].extracted.image).toBeNull();

		clock.run(10);
		await vi.waitFor(() => expect(loadImage).toHaveBeenCalledTimes(1));
		expect(fetchRecovery).toHaveBeenCalledTimes(1);
		expect(loadImage).toHaveBeenCalledWith(
			expect.objectContaining({ url: poster, kind: 'poster', source: 'ssr' }),
			expect.any(AbortSignal),
		);
		expect(samples).toHaveLength(1);
		if (!resolveImage) throw new Error('recovery image loader did not start');
		resolveImage({ width: 300, height: 450 });
		await session.whenIdle();
		expect(samples.at(-1)?.extracted).toMatchObject({
			name: 'Recovered game',
			image: { url: poster, kind: 'poster' },
		});
	});

	it('uses current-document poster without invoking recovery', async () => {
		const fetchRecovery = vi.fn();
		const clock = scheduler();
		const samples: MetadataSample[] = [];
		const session = new GameMetadataSession({
			document: { documentElement: null, body: null } as unknown as Document,
			buildDom: () => ({ title: '', h1Text: '', images: [], ogImage: '' }),
			extract: () => ({
				name: 'Current page game',
				surface: 'play-preview',
				locale: undefined,
				image: { url: poster, kind: 'poster' },
			}),
			fetchRecovery,
			onSample: (sample) => {
				samples.push(sample);
				return true;
			},
			fallbackDelaysMs: [10],
			schedule: clock.schedule,
			cancel: clock.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});
		enter(session);
		await session.whenIdle();
		expect(samples).toHaveLength(1);
		expect(fetchRecovery).not.toHaveBeenCalled();
	});

	it('uses exact canonical SSR art before DisplayCatalog', async () => {
		const fetchRecovery = vi.fn(async (input: RequestInfo | URL) =>
			response(String(input), 'exact', { headers: { 'content-type': 'text/html' } }),
		);
		const { session, clock, samples } = recoverySession({
			fetchRecovery,
			parseSsrHtml: () => exactSsr(),
		});
		enter(session);
		await session.whenIdle();
		clock.run(10);
		await session.whenIdle();
		expect(fetchRecovery).toHaveBeenCalledTimes(1);
		expect(hostOf(fetchRecovery.mock.calls[0][0])).toBe('play.xbox.com');
		expect(samples.at(-1)?.extracted.image?.kind).toBe('poster');
	});

	it('falls back once to credential-free catalog when canonical fetch rejects', async () => {
		const fetchRecovery = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (hostOf(url) === 'play.xbox.com') throw new Error('canonical network failure');
			expect(init).toMatchObject({ credentials: 'omit', redirect: 'manual' });
			return response(url, catalogPayload(), {
				headers: { 'content-type': 'application/json' },
			});
		});
		const { session, clock, samples } = recoverySession({ fetchRecovery });
		enter(session);
		await session.whenIdle();
		clock.run(10);
		await session.whenIdle();
		const catalogCalls = fetchRecovery.mock.calls.filter(
			([input]) => hostOf(input as RequestInfo | URL) === 'displaycatalog.mp.microsoft.com',
		);
		expect(catalogCalls).toHaveLength(1);
		expect(catalogCalls[0][1]).toMatchObject({ credentials: 'omit', redirect: 'manual' });
		expect(samples.at(-1)?.extracted).toMatchObject({
			name: 'Catalog game',
			image: { url: poster, kind: 'poster' },
		});
	});

	it.each([
		['wrong StoreId', () => exactSsr(NEXT_ID)],
		['missing StoreId', () => []],
	])(
		'falls back once to credential-free catalog when canonical SSR has %s',
		async (_case, parseSsrHtml) => {
			const fetchRecovery = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (hostOf(url) === 'play.xbox.com') {
					return response(url, 'wrong', { headers: { 'content-type': 'text/html' } });
				}
				expect(init?.credentials).toBe('omit');
				expect(init?.redirect).toBe('manual');
				return response(url, catalogPayload(), { headers: { 'content-type': 'application/json' } });
			});
			const { session, clock, samples } = recoverySession({ fetchRecovery, parseSsrHtml });
			enter(session);
			await session.whenIdle();
			clock.run(10);
			await session.whenIdle();
			expect(fetchRecovery).toHaveBeenCalledTimes(2);
			expect(samples.at(-1)?.extracted).toMatchObject({
				name: 'Catalog game',
				image: { url: poster, kind: 'poster' },
			});
		},
	);

	it('passes active locale to catalog and keeps later same-kind art after an invalid candidate', async () => {
		const invalidTile = 'https://store-images.s-microsoft.com/image/apps.1.2.invalid-tile.png';
		const validTile = 'https://store-images.s-microsoft.com/image/apps.1.2.valid-tile.png';
		const fetchRecovery = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (hostOf(url) === 'play.xbox.com') {
				return response(url, 'wrong', { headers: { 'content-type': 'text/html' } });
			}
			return response(
				url,
				JSON.stringify({
					Products: [
						{
							ProductId: ID,
							LocalizedProperties: [
								{
									Language: 'fr-FR',
									ProductTitle: 'French game',
									Images: [{ ImagePurpose: 'BoxArt', Uri: validTile }],
								},
								{
									Language: 'EN-us',
									ProductTitle: 'English game',
									Images: [
										{ ImagePurpose: 'BoxArt', Uri: invalidTile },
										{ ImagePurpose: 'BoxArt', Uri: validTile },
									],
								},
							],
						},
					],
				}),
				{ headers: { 'content-type': 'application/json' } },
			);
		});
		const loadImage = vi.fn((candidate: { url: string }) =>
			candidate.url === invalidTile ? { width: 1200, height: 300 } : { width: 600, height: 600 },
		);
		const { session, clock, samples } = recoverySession({
			fetchRecovery,
			parseSsrHtml: () => [],
			loadImage,
		});
		enter(session, ID, 'en-us');
		await session.whenIdle();
		clock.run(10);
		await session.whenIdle();
		expect(loadImage).toHaveBeenCalledTimes(2);
		expect(samples.at(-1)?.extracted).toMatchObject({
			name: 'English game',
			image: { url: validTile, kind: 'tile' },
		});
	});

	it.each(['status', 'type', 'URL'] as const)(
		'discards %s-rejected recovery body before catalog fallback',
		async (failure) => {
			let cancelled = false;
			const fetchRecovery = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (hostOf(url) !== 'play.xbox.com') {
					return response(url, catalogPayload(), {
						headers: { 'content-type': 'application/json' },
					});
				}
				const rejectedUrl = failure === 'URL' ? `https://evil.test/products/${ID}` : url;
				return response(
					rejectedUrl,
					new ReadableStream({
						cancel() {
							cancelled = true;
						},
					}),
					{
						...(failure === 'status' ? { status: 500 } : {}),
						headers: { 'content-type': failure === 'type' ? 'text/plain' : 'text/html' },
					},
				);
			});
			const { session, clock, samples } = recoverySession({
				fetchRecovery,
				parseSsrHtml: () => [],
			});
			enter(session);
			await session.whenIdle();
			clock.run(10);
			await session.whenIdle();
			expect(cancelled).toBe(true);
			expect(samples.at(-1)?.extracted.image).toMatchObject({ url: poster, kind: 'poster' });
		},
	);

	it('limits HTML and catalog to one attempt per generation, then allows next generation retry', async () => {
		const fetchRecovery = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			const isHtml = hostOf(url) === 'play.xbox.com';
			return response(url, isHtml ? 'wrong' : '{}', {
				headers: { 'content-type': isHtml ? 'text/html' : 'application/json' },
			});
		});
		const { session, clock } = recoverySession({ fetchRecovery, parseSsrHtml: () => [] });
		enter(session);
		await session.whenIdle();
		clock.run(10);
		await session.whenIdle();
		clock.run(20);
		await session.whenIdle();
		expect(fetchRecovery).toHaveBeenCalledTimes(2);

		enter(session, NEXT_ID);
		await session.whenIdle();
		clock.run(10);
		await session.whenIdle();
		expect(fetchRecovery).toHaveBeenCalledTimes(4);
	});

	it('aborts canonical fetch on route change and late response cannot sample old route', async () => {
		let resolveFetch: ((value: Response) => void) | undefined;
		let aborted = false;
		const fetchRecovery = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
			init?.signal?.addEventListener('abort', () => {
				aborted = true;
			});
			return new Promise<Response>((resolve) => {
				resolveFetch = resolve;
			});
		});
		const { session, clock, samples } = recoverySession({
			fetchRecovery,
			parseSsrHtml: () => exactSsr(),
		});
		enter(session);
		await session.whenIdle();
		clock.run(10);
		await vi.waitFor(() => expect(fetchRecovery).toHaveBeenCalledTimes(1));
		const oldCount = samples.filter((sample) => sample.productId === ID).length;
		enter(session, NEXT_ID);
		if (!resolveFetch) throw new Error('canonical fetch did not start');
		resolveFetch(
			response(`https://play.xbox.com/products/${ID}/recovery-game`, 'late', {
				headers: { 'content-type': 'text/html' },
			}),
		);
		await session.whenIdle();
		expect(aborted).toBe(true);
		expect(samples.filter((sample) => sample.productId === ID)).toHaveLength(oldCount);
	});

	it('cancel aborts canonical fetch and late response cannot add a sample', async () => {
		let resolveFetch: ((value: Response) => void) | undefined;
		let aborted = false;
		const fetchRecovery = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
			init?.signal?.addEventListener('abort', () => {
				aborted = true;
			});
			return new Promise<Response>((resolve) => {
				resolveFetch = resolve;
			});
		});
		const parseSsrHtml = vi.fn(() => exactSsr());
		const { session, clock, samples } = recoverySession({ fetchRecovery, parseSsrHtml });
		enter(session);
		await session.whenIdle();
		clock.run(10);
		await vi.waitFor(() => expect(fetchRecovery).toHaveBeenCalledTimes(1));
		const sampleCount = samples.length;
		session.cancel();
		expect(aborted).toBe(true);
		if (!resolveFetch) throw new Error('canonical fetch did not start');
		resolveFetch(
			response(`https://play.xbox.com/products/${ID}/recovery-game`, 'late', {
				headers: { 'content-type': 'text/html' },
			}),
		);
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		expect(fetchRecovery).toHaveBeenCalledTimes(1);
		expect(parseSsrHtml).not.toHaveBeenCalled();
		expect(samples).toHaveLength(sampleCount);
	});

	it('hard stop aborts hanging recovery and completes without waiting for fetch', async () => {
		let now = 0;
		let aborts = 0;
		const fetchRecovery = vi.fn(
			(_input: RequestInfo | URL, init?: RequestInit) =>
				new Promise<Response>(() => {
					init?.signal?.addEventListener(
						'abort',
						() => {
							aborts += 1;
						},
						{ once: true },
					);
				}),
		);
		const { session, clock, completed } = recoverySession({
			fetchRecovery,
			maxDurationMs: 100,
			now: () => now,
		});
		enter(session);
		await session.whenIdle();
		clock.run(10);
		await Promise.resolve();
		now = 100;
		clock.run(100);
		await session.whenIdle();
		expect(aborts).toBe(1);
		expect(completed).toEqual(['timeout']);
	});
});
