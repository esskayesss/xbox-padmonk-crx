// Passive game metadata capture for live Xbox visits (ISOLATED world).
//
// One route at a time. Entering a game route commits one lastSeen touch plus
// whatever identity-bound name/art the page already shows. Only while the
// durable entry still lacks a name or poster art does capture watch the DOM
// (debounced, bounded by maxDurationMs) for improvements. It never opens tabs,
// never fetches, and never outlives the route that started it.

import {
	mergeSeenGameObservation,
	type SeenGame,
	type SeenGameObservation,
} from '../core/profiles';
import type { GameImageKind, GameSurface } from '../core/game-surfaces';
import {
	buildGameMetadataDom,
	extractGameMetadataFromDom,
	normalizeGameTitle,
	type GameMetadataCatalogCandidate,
	type GameMetadataDom,
} from './game-metadata';

export interface CaptureRoute {
	productId: string;
	pathname: string;
	surface: GameSurface;
	slug: string;
	locale?: string;
}

export interface ImageSize {
	width: number;
	height: number;
}

export interface MetadataCaptureOptions {
	document: Document;
	/** Current durable entry for productId. */
	read: (productId: string) => Promise<SeenGame | undefined>;
	/** Persist one partial observation; resolves true once durably committed. */
	commit: (productId: string, observation: SeenGameObservation) => Promise<boolean>;
	/** Live SPA location still matches the route stamp. */
	isRouteLive: (route: CaptureRoute) => boolean;
	buildDom?: (doc: Document) => GameMetadataDom;
	loadImage?: (url: string, signal: AbortSignal) => Promise<ImageSize | null>;
	observe?: (target: Node, callback: () => void) => { disconnect(): void };
	schedule?: (callback: () => void, delayMs: number) => unknown;
	cancel?: (timer: unknown) => void;
	now?: () => number;
	maxDurationMs?: number;
	debounceMs?: number;
	fallbackDelaysMs?: readonly number[];
	imageTimeoutMs?: number;
	/** Window after entering a new product during which the previous header is treated as stale paint. */
	transitionGraceMs?: number;
}

interface Run {
	route: CaptureRoute;
	generation: number;
	enteredAt: number;
	touchPending: boolean;
	busy: boolean;
	again: boolean;
	watching: boolean;
	observer: { disconnect(): void } | null;
	debounce: unknown;
	timers: unknown[];
	abort: AbortController;
}

const MAX_IMAGE_CANDIDATES = 4;

/** Name + poster art is the best a passive visit can learn; stop watching then. */
export function seenGameMetadataComplete(game: SeenGame | undefined): boolean {
	return Boolean(game?.name.trim()) && game?.imageKind === 'poster';
}

export function imageDimensionsValid(kind: GameImageKind, width: number, height: number): boolean {
	if (!(width > 0 && height > 0)) return false;
	if (kind === 'poster') return height / width >= 1.2;
	if (kind === 'hero') return width / height >= 1.35;
	const ratio = width / height;
	return ratio >= 0.65 && ratio <= 1.6;
}

/** Whether applying observation would change durable metadata fields (ignoring lastSeen). */
export function observationChangesMetadata(
	existing: SeenGame | undefined,
	observation: Omit<SeenGameObservation, 'touchLastSeen'>,
): boolean {
	const merged = mergeSeenGameObservation(
		existing,
		{ ...observation, touchLastSeen: false },
		existing?.lastSeen ?? 0,
	);
	return (
		merged.name !== (existing?.name ?? '') ||
		merged.slug !== (existing?.slug ?? '') ||
		merged.surface !== existing?.surface ||
		merged.locale !== existing?.locale ||
		merged.imageUrl !== existing?.imageUrl ||
		merged.imageKind !== existing?.imageKind
	);
}

function loadImageElement(url: string, signal: AbortSignal): Promise<ImageSize | null> {
	return new Promise((resolve) => {
		const image = new Image();
		const settle = (result: ImageSize | null): void => {
			image.onload = image.onerror = null;
			signal.removeEventListener('abort', onAbort);
			resolve(result);
		};
		const onAbort = (): void => settle(null);
		if (signal.aborted) return settle(null);
		signal.addEventListener('abort', onAbort, { once: true });
		image.onload = () =>
			settle(
				image.naturalWidth > 0 ? { width: image.naturalWidth, height: image.naturalHeight } : null,
			);
		image.onerror = () => settle(null);
		image.src = url;
	});
}

function mutationObserve(target: Node, callback: () => void): { disconnect(): void } {
	if (typeof MutationObserver === 'undefined') return { disconnect: () => undefined };
	const observer = new MutationObserver(callback);
	observer.observe(target, {
		subtree: true,
		childList: true,
		characterData: true,
		attributes: true,
		attributeFilter: ['src', 'srcset', 'alt', 'class', 'data-testid', 'data-test-id'],
	});
	return observer;
}

export class GameMetadataCapture {
	private generation = 0;
	private run: Run | null = null;
	/** Last accepted identity, used to ignore the previous game's header during SPA transitions. */
	private lastAccepted: { productId: string; nameNorm: string; imageUrl: string } | null = null;
	/** Recently clicked catalog card hints (in-memory only, rescues direct /launch/ visits). */
	private primed = new Map<
		string,
		{ name?: string; imageUrl?: string; imageKind?: GameImageKind }
	>();
	private readonly opts: Required<
		Omit<MetadataCaptureOptions, 'document' | 'read' | 'commit' | 'isRouteLive'>
	> &
		Pick<MetadataCaptureOptions, 'document' | 'read' | 'commit' | 'isRouteLive'>;

	constructor(options: MetadataCaptureOptions) {
		this.opts = {
			buildDom: buildGameMetadataDom,
			loadImage: loadImageElement,
			observe: mutationObserve,
			schedule: (callback, delay) => globalThis.setTimeout(callback, delay),
			cancel: (timer) => globalThis.clearTimeout(timer as number),
			now: () => Date.now(),
			maxDurationMs: 15_000,
			debounceMs: 150,
			fallbackDelaysMs: [1_000, 3_000, 8_000],
			imageTimeoutMs: 2_500,
			transitionGraceMs: 3_000,
			...options,
		};
	}

	/** Product currently being captured, or null. */
	activeProductId(): string | null {
		return this.run?.route.productId ?? null;
	}

	/** Cache passive metadata from a clicked Xbox game card for the upcoming route. */
	prime(
		productId: string,
		hint: { name?: string; imageUrl?: string; imageKind?: GameImageKind },
	): void {
		if (!productId || (!hint.name && !hint.imageUrl)) return;
		const prev = this.primed.get(productId);
		this.primed.delete(productId);
		this.primed.set(productId, {
			...(prev?.name || hint.name ? { name: hint.name || prev?.name } : {}),
			...(prev?.imageUrl || hint.imageUrl
				? {
						imageUrl: hint.imageUrl || prev?.imageUrl,
						imageKind: hint.imageUrl ? hint.imageKind : prev?.imageKind,
					}
				: {}),
		});
		if (this.primed.size > 64) {
			const oldest = this.primed.keys().next().value;
			if (oldest !== undefined) this.primed.delete(oldest);
		}
	}

	/** Start capture for a route. Re-entering the identical route is a no-op. */
	enter(route: CaptureRoute): void {
		const current = this.run;
		if (
			current &&
			current.route.productId === route.productId &&
			current.route.pathname === route.pathname &&
			(current.busy || current.watching || !current.touchPending)
		) {
			return;
		}
		this.cancel();
		const run: Run = {
			route,
			generation: ++this.generation,
			enteredAt: this.opts.now(),
			touchPending: true,
			busy: false,
			again: false,
			watching: false,
			observer: null,
			debounce: null,
			timers: [],
			abort: new AbortController(),
		};
		this.run = run;
		void this.sample(run);
	}

	cancel(): void {
		const run = this.run;
		if (!run) return;
		this.run = null;
		this.stopWatching(run);
		run.abort.abort();
	}

	/** Resolves once the active run has no sample in flight (tests). */
	async whenIdle(): Promise<void> {
		for (let i = 0; i < 100 && this.run?.busy; i++) {
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
		}
	}

	private live(run: Run): boolean {
		return (
			this.run === run && run.generation === this.generation && this.opts.isRouteLive(run.route)
		);
	}

	private async sample(run: Run): Promise<void> {
		if (!this.live(run)) return;
		if (run.busy) {
			run.again = true;
			return;
		}
		run.busy = true;
		try {
			do {
				run.again = false;
				await this.sampleOnce(run);
			} while (run.again && this.live(run));
		} catch {
			/* a failed sample keeps any pending touch; later triggers retry */
		} finally {
			run.busy = false;
		}
	}

	private async sampleOnce(run: Run): Promise<void> {
		const { route } = run;
		const existing = await this.opts.read(route.productId);
		if (!this.live(run)) return;

		const base: Omit<SeenGameObservation, 'touchLastSeen'> = {
			...(route.slug ? { slug: route.slug } : {}),
			surface: route.surface,
			...(route.locale ? { locale: route.locale } : {}),
		};
		let observation = base;
		const alreadyComplete = seenGameMetadataComplete(existing);
		if (alreadyComplete) {
			// Guard the NEXT route against stale header paint even when this entry is complete.
			this.rememberIdentity(
				route.productId,
				normalizeGameTitle(existing!.name),
				existing!.imageUrl ?? '',
			);
		}
		// Always run one passive extraction pass so renamed games or seasonal posters upsert.
		const extracted = extractGameMetadataFromDom(
			this.opts.buildDom(this.opts.document),
			{ productId: route.productId, slug: route.slug || undefined, locale: route.locale },
			route.surface,
		);
		const hint = this.primed.get(route.productId);
		const candidates = [...(extracted.candidates ?? [])];
		if (hint?.imageUrl) {
			candidates.push({
				url: hint.imageUrl,
				kind: hint.imageKind ?? 'poster',
				source: 'catalog',
			});
		}
		const image = await this.verifiedImage(run, candidates);
		if (!this.live(run)) return;
		const name = extracted.name.trim() || hint?.name?.trim() || '';
		if (!this.isStaleHeader(run, normalizeGameTitle(name), image?.url ?? '')) {
			observation = {
				...base,
				...(name ? { name } : {}),
				...(image ? { imageUrl: image.url, imageKind: image.kind } : {}),
			};
		}

		let after = existing;
		if (run.touchPending || observationChangesMetadata(existing, observation)) {
			let ok = false;
			try {
				ok = await this.opts.commit(route.productId, {
					...observation,
					touchLastSeen: run.touchPending,
				});
			} catch {
				ok = false;
			}
			if (!this.live(run)) return;
			if (ok) {
				run.touchPending = false;
				after = mergeSeenGameObservation(existing, { ...observation, touchLastSeen: false }, 0);
			}
		}

		if (!run.touchPending && seenGameMetadataComplete(after)) {
			this.finish(run);
		} else {
			this.watch(run);
		}
	}

	/** First candidate whose loaded dimensions match its claimed kind. */
	private async verifiedImage(
		run: Run,
		candidates: readonly GameMetadataCatalogCandidate[],
	): Promise<{ url: string; kind: GameImageKind } | null> {
		for (const candidate of candidates.slice(0, MAX_IMAGE_CANDIDATES)) {
			const size =
				candidate.loaded && candidate.width && candidate.height
					? { width: candidate.width, height: candidate.height }
					: await this.loadWithTimeout(run, candidate.url);
			if (!this.live(run)) return null;
			if (!size) continue;
			if (candidate.source === 'catalog') {
				const actualKind: GameImageKind =
					size.height / size.width >= 1.2
						? 'poster'
						: size.width / size.height >= 1.35
							? 'hero'
							: 'tile';
				return { url: candidate.url, kind: actualKind };
			}
			if (imageDimensionsValid(candidate.kind, size.width, size.height)) {
				return { url: candidate.url, kind: candidate.kind };
			}
		}
		return null;
	}

	private loadWithTimeout(run: Run, url: string): Promise<ImageSize | null> {
		const controller = new AbortController();
		const onRunAbort = (): void => controller.abort();
		run.abort.signal.addEventListener('abort', onRunAbort, { once: true });
		const timer = this.opts.schedule(() => controller.abort(), this.opts.imageTimeoutMs);
		return new Promise<ImageSize | null>((resolve) => {
			const done = (result: ImageSize | null): void => {
				this.opts.cancel(timer);
				run.abort.signal.removeEventListener('abort', onRunAbort);
				resolve(result);
			};
			controller.signal.addEventListener('abort', () => done(null), { once: true });
			this.opts.loadImage(url, controller.signal).then(done, () => done(null));
		});
	}

	/**
	 * SPA navigation can briefly keep the previous game's h1/art painted under the
	 * new route. Treat an exact repeat of the prior identity as stale during grace.
	 */
	private isStaleHeader(run: Run, nameNorm: string, imageUrl: string): boolean {
		const prior = this.lastAccepted;
		const productId = run.route.productId;
		if (prior && prior.productId !== productId) {
			const nameMatches = nameNorm !== '' && nameNorm === prior.nameNorm;
			const imageMatches = imageUrl !== '' && imageUrl === prior.imageUrl;
			if (
				(nameMatches || imageMatches) &&
				this.opts.now() - run.enteredAt < this.opts.transitionGraceMs
			) {
				return true;
			}
		}
		this.rememberIdentity(productId, nameNorm, imageUrl);
		return false;
	}

	/** Record accepted identity, keeping prior same-product fields a blank sample lacks. */
	private rememberIdentity(productId: string, nameNorm: string, imageUrl: string): void {
		if (!nameNorm && !imageUrl) return;
		const prior = this.lastAccepted;
		const same = prior?.productId === productId ? prior : undefined;
		this.lastAccepted = {
			productId,
			nameNorm: nameNorm || same?.nameNorm || '',
			imageUrl: imageUrl || same?.imageUrl || '',
		};
	}

	private watch(run: Run): void {
		if (run.watching || !this.live(run)) return;
		run.watching = true;
		const trigger = (): void => void this.sample(run);
		const root = this.opts.document.documentElement ?? this.opts.document.body;
		if (root) {
			try {
				run.observer = this.opts.observe(root, () => {
					if (run.debounce != null) this.opts.cancel(run.debounce);
					run.debounce = this.opts.schedule(() => {
						run.debounce = null;
						trigger();
					}, this.opts.debounceMs);
				});
			} catch {
				run.observer = null;
			}
		}
		const elapsed = this.opts.now() - run.enteredAt;
		for (const delay of this.opts.fallbackDelaysMs) {
			if (delay > elapsed && delay < this.opts.maxDurationMs) {
				run.timers.push(this.opts.schedule(trigger, delay - elapsed));
			}
		}
		run.timers.push(
			this.opts.schedule(() => this.finish(run), Math.max(0, this.opts.maxDurationMs - elapsed)),
		);
	}

	private stopWatching(run: Run): void {
		run.observer?.disconnect();
		run.observer = null;
		if (run.debounce != null) this.opts.cancel(run.debounce);
		run.debounce = null;
		for (const timer of run.timers) this.opts.cancel(timer);
		run.timers = [];
	}

	/** Stop watching but keep the route identity so same-route re-resolves stay no-ops. */
	private finish(run: Run): void {
		this.stopWatching(run);
		run.watching = true;
	}
}
