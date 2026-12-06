// Route-scoped game metadata sampling for Xbox SPA pages.
// Generation-cancelled observers/timers never commit after navigation.
// Per-generation samples serialize through a single promise chain so
// overlapping observer/fallback triggers cannot double-touch or race writes.

import { imageKindRank } from '../core/game-art';
import type { GameImageKind, GameSurface } from '../core/game-surfaces';
import {
	mergeSeenGameObservation,
	type SeenGame,
	type SeenGameObservation,
} from '../core/profiles';
import {
	buildGameMetadataDom,
	buildGameRouteUrl,
	extractGameMetadataFromDom,
	normalizeGameTitle,
	type ExtractedGameMetadata,
	type GameMetadataCatalogCandidate,
	type GameMetadataContext,
	type GameMetadataDom,
	type SsrGameMetadataRecord,
} from './game-metadata';
import {
	CANONICAL_HTML_MAX_BYTES,
	DISPLAY_CATALOG_MAX_BYTES,
	discardRecoveryResponse,
	displayCatalogRequestUrl,
	isValidRecoveryResponse,
	parseDisplayCatalogCandidates,
	parseSsrLoaderDataFromHtml,
	readBoundedResponseText,
	recoveryCandidatesFromSsrRecords,
} from './game-metadata-recovery';

export interface MetadataSample {
	generation: number;
	productId: string;
	pathname: string;
	surface: GameSurface;
	extracted: ExtractedGameMetadata;
	/** Route-validated slug (may be empty). */
	slug: string;
	locale?: string;
}

/**
 * Persistence outcome for one sample.
 * - true: durable state already current (no-op) or mutation+post-read succeeded
 * - false: invalid route, failed mutation, or incomplete commit
 * Early-complete only fires on true.
 */
export type MetadataSampleHandler = (sample: MetadataSample) => boolean | Promise<boolean>;

/** Why a route generation ended naturally (not cancel()). */
export type MetadataSessionCompleteReason = 'poster' | 'timeout';

export interface MetadataSessionCompleteInfo {
	reason: MetadataSessionCompleteReason;
	productId: string;
	generation: number;
	/** True when at least one sample durably persisted (onSample returned true). */
	persistenceSucceeded: boolean;
	/** Best image kind from samples where onSample returned true. */
	bestImageKind?: GameImageKind;
}

export type MetadataSessionCompleteHandler = (info: MetadataSessionCompleteInfo) => void;

export interface MetadataImageLoadResult {
	width: number;
	height: number;
}

export interface GameMetadataSessionOptions {
	/** Live Document (production) or test double. */
	document: Document;
	/** Build DOM surface; defaults to production adapter. */
	buildDom?: (doc: Document) => GameMetadataDom;
	/** Pure extract; defaults to extractGameMetadataFromDom. */
	extract?: (
		dom: GameMetadataDom,
		context: GameMetadataContext,
		surface: GameSurface,
	) => ExtractedGameMetadata;
	onSample: MetadataSampleHandler;
	/**
	 * Optional: fires once when a generation completes via poster early-stop or
	 * hard-stop timeout. Not called on cancel(). Track bestImageKind only for
	 * samples where onSample returned true.
	 */
	onComplete?: MetadataSessionCompleteHandler;
	/** Max time to keep sampling after route entry (default 15s). */
	maxDurationMs?: number;
	/** Debounce for MutationObserver bursts (default 120ms). */
	debounceMs?: number;
	/** Fallback sample delays after immediate sample (ms). */
	fallbackDelaysMs?: readonly number[];
	/**
	 * Grace window after product change during which an identical prior
	 * fingerprint (same title+art) is still treated as SPA stale paint.
	 * After grace, stable identical metadata may be accepted (same-title SKUs).
	 * Default 3000ms.
	 */
	transitionGraceMs?: number;
	/** Bound for waiting all eligible route-bound cover candidates (default 2500ms). */
	candidateTimeoutMs?: number;
	/**
	 * Injectable URL loader for SSR/unloaded DOM candidates. Receives a signal
	 * aborted on candidate timeout, route cancel, or natural session completion.
	 * Null means failed image.
	 */
	loadImage?: (
		candidate: GameMetadataCatalogCandidate,
		signal?: AbortSignal,
	) => MetadataImageLoadResult | null | Promise<MetadataImageLoadResult | null>;
	/** Injected in tests; production uses extension-content fetch. */
	fetchRecovery?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
	/** Injectable detached canonical HTML parser; defaults to browser DOMParser path. */
	parseSsrHtml?: (html: string) => readonly SsrGameMetadataRecord[];
	schedule?: (callback: () => void, delayMs: number) => unknown;
	cancel?: (timer: unknown) => void;
	/** Injectable clock for deterministic transition-grace tests. */
	now?: () => number;
	/** Inject observer for tests; default uses MutationObserver when available. */
	observe?: (target: Node, callback: () => void) => { disconnect: () => void };
}

const DEFAULT_FALLBACK_DELAYS_MS = [250, 750, 1500, 3000, 6000, 10000, 15000] as const;
const DEFAULT_TRANSITION_GRACE_MS = 3_000;
export const DEFAULT_CANDIDATE_TIMEOUT_MS = 2_500;

function dimensionsValid(kind: GameImageKind, width: number, height: number): boolean {
	if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
		return false;
	if (kind === 'poster') return height / width >= 1.2;
	if (kind === 'hero') return width / height >= 1.35;
	// Catalog tiles are usually square; permit modest card variants, never banners.
	const ratio = width / height;
	return ratio >= 0.65 && ratio <= 1.6;
}

function loadImageInDocument(
	candidate: GameMetadataCatalogCandidate,
	signal?: AbortSignal,
): Promise<MetadataImageLoadResult | null> {
	return new Promise((resolve) => {
		let settled = false;
		let image: HTMLImageElement | null = null;
		const settle = (result: MetadataImageLoadResult | null): void => {
			if (settled) return;
			settled = true;
			if (image) {
				image.onload = null;
				image.onerror = null;
				image.src = '';
			}
			signal?.removeEventListener('abort', onAbort);
			resolve(result);
		};
		const onAbort = (): void => settle(null);
		if (signal?.aborted) {
			settle(null);
			return;
		}
		try {
			image = new Image();
			image.onload = () =>
				settle(
					image && image.naturalWidth > 0 && image.naturalHeight > 0
						? { width: image.naturalWidth, height: image.naturalHeight }
						: null,
				);
			image.onerror = () => settle(null);
			signal?.addEventListener('abort', onAbort, { once: true });
			image.src = candidate.url;
			if (image.complete) {
				settle(
					image.naturalWidth > 0 && image.naturalHeight > 0
						? { width: image.naturalWidth, height: image.naturalHeight }
						: null,
				);
			}
		} catch {
			settle(null);
		}
	});
}

/** Fingerprint of accepted product identity (product + h1 + art URL). */
interface IdentityFingerprint {
	productId: string;
	nameNorm: string;
	imageUrl: string;
}

interface ActiveRoute {
	generation: number;
	productId: string;
	pathname: string;
	surface: GameSurface;
	slug: string;
	locale?: string;
	timers: unknown[];
	observer: { disconnect: () => void } | null;
	debounceTimer: unknown | null;
	done: boolean;
	/** Serializes all samples for this generation (single-flight chain). */
	sampleChain: Promise<void>;
	/** True while one sample is running; triggers coalesce into one rerun. */
	sampleInFlight: boolean;
	runAgain: boolean;
	/** Hard-stop entered: discard reruns but allow one final extraction. */
	closing: boolean;
	/** Candidate loaders owned by this route; always abort during teardown. */
	loadControllers: Set<AbortController>;
	/** Wall time when this route generation started (for transition grace). */
	enteredAt: number;
	/** Absolute route deadline. Candidate waits never cross it. */
	deadlineAt: number;
	/** True once any onSample invocation explicitly confirmed durable persistence. */
	persistenceSucceeded: boolean;
	/** Best image kind from samples where onSample returned true. */
	bestPersistedImageKind?: GameImageKind;
	/** Route-local sampling budget; refresh routes may be shorter than normal visits. */
	maxDurationMs: number;
	/** True once onComplete has been delivered for this generation. */
	completedNotified: boolean;
	/** First local extraction ran; recovery starts only on a subsequent sample. */
	primarySampleCompleted: boolean;
	recoveryControllers: Set<AbortController>;
	htmlRecoveryAttempted: boolean;
	catalogRecoveryAttempted: boolean;
}

/**
 * Pure live-route check for a metadata sample stamp. Bridge passes
 * location.pathname + gameRefFromPath(...).productId; tests inject doubles.
 * Never combines a new path with an old product id.
 */
export function metadataSampleMatchesLiveRoute(
	sample: Pick<MetadataSample, 'pathname' | 'productId'>,
	livePathname: string,
	liveProductId: string | null | undefined,
): boolean {
	if (livePathname !== sample.pathname) return false;
	return (liveProductId ?? null) === sample.productId;
}

/**
 * Strip query/fragment for stale-header image fingerprint comparison only.
 * Persisted observation URLs remain the trusted store URL from extraction.
 */
export function canonicalImageFingerprintUrl(imageUrl: string): string {
	if (!imageUrl) return imageUrl;
	try {
		const parsed = new URL(imageUrl);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return imageUrl;
		parsed.search = '';
		parsed.hash = '';
		return parsed.toString();
	} catch {
		return imageUrl;
	}
}

/** Build fingerprint key for transition stale-header comparison. */
export function metadataIdentityFingerprint(
	productId: string,
	nameNorm: string,
	imageUrl: string,
): string {
	return `${productId}\0${nameNorm}\0${canonicalImageFingerprintUrl(imageUrl)}`;
}

/**
 * One active route-scoped metadata session. Cancels prior work on route change.
 * Samples immediately, on relevant DOM mutations (debounced), and on a bounded
 * fallback schedule long enough for late SPA render (~15s).
 *
 * Samples serialize per generation: every onSample is awaited before the next
 * runs, early-complete only fires after a settled successful poster+name commit,
 * and hard-stop enqueues a final sample before tearing down.
 */
export class GameMetadataSession {
	private generation = 0;
	private active: ActiveRoute | null = null;
	private readonly buildDom: (doc: Document) => GameMetadataDom;
	private readonly extract: (
		dom: GameMetadataDom,
		context: GameMetadataContext,
		surface: GameSurface,
	) => ExtractedGameMetadata;
	private readonly onSample: MetadataSampleHandler;
	private readonly onComplete: MetadataSessionCompleteHandler | undefined;
	private readonly maxDurationMs: number;
	private readonly debounceMs: number;
	private readonly fallbackDelaysMs: readonly number[];
	private readonly transitionGraceMs: number;
	private readonly candidateTimeoutMs: number;
	private readonly loadImage: (
		candidate: GameMetadataCatalogCandidate,
		signal?: AbortSignal,
	) => MetadataImageLoadResult | null | Promise<MetadataImageLoadResult | null>;
	private readonly schedule: (callback: () => void, delayMs: number) => unknown;
	private readonly cancelTimer: (timer: unknown) => void;
	private readonly now: () => number;
	private readonly observe: (target: Node, callback: () => void) => { disconnect: () => void };
	private readonly document: Document;
	private readonly fetchRecovery: (
		input: RequestInfo | URL,
		init?: RequestInit,
	) => Promise<Response>;
	private readonly parseSsrHtml: (html: string) => readonly SsrGameMetadataRecord[];

	/**
	 * Last accepted identity across route generations. Used to detect SPA
	 * stale headers where the new product still shows the previous h1/art.
	 * Fingerprint = productId + normalized h1 + image URL (not name alone).
	 */
	private lastAccepted: IdentityFingerprint | null = null;

	constructor(options: GameMetadataSessionOptions) {
		this.document = options.document;
		this.fetchRecovery = options.fetchRecovery ?? ((input, init) => globalThis.fetch(input, init));
		this.parseSsrHtml = options.parseSsrHtml ?? parseSsrLoaderDataFromHtml;
		this.buildDom = options.buildDom ?? buildGameMetadataDom;
		this.extract = options.extract ?? extractGameMetadataFromDom;
		this.onSample = options.onSample;
		this.onComplete = options.onComplete;
		this.maxDurationMs = options.maxDurationMs ?? 15_000;
		this.debounceMs = options.debounceMs ?? 120;
		this.fallbackDelaysMs = options.fallbackDelaysMs ?? DEFAULT_FALLBACK_DELAYS_MS;
		this.transitionGraceMs = options.transitionGraceMs ?? DEFAULT_TRANSITION_GRACE_MS;
		this.candidateTimeoutMs = options.candidateTimeoutMs ?? DEFAULT_CANDIDATE_TIMEOUT_MS;
		this.loadImage = options.loadImage ?? loadImageInDocument;
		this.schedule =
			options.schedule ?? ((callback, delay) => globalThis.setTimeout(callback, delay));
		this.cancelTimer = options.cancel ?? ((timer) => globalThis.clearTimeout(timer as number));
		this.now = options.now ?? (() => Date.now());
		this.observe =
			options.observe ??
			((target, callback) => {
				if (typeof MutationObserver === 'undefined') {
					return { disconnect: () => undefined };
				}
				const observer = new MutationObserver(() => callback());
				observer.observe(target, {
					subtree: true,
					childList: true,
					characterData: true,
					attributes: true,
					attributeFilter: [
						'src',
						'srcset',
						'alt',
						'class',
						'id',
						'type',
						'data-testid',
						'data-test-id',
					],
				});
				return observer;
			});
	}

	/** Current generation (0 before first enter). */
	currentGeneration(): number {
		return this.generation;
	}

	/** Active product id if sampling, else null. */
	activeProductId(): string | null {
		return this.active && !this.active.done ? this.active.productId : null;
	}

	/**
	 * Wait until the active generation's sample chain is idle (all enqueued
	 * samples settled). No-op when no active route. Safe for tests.
	 */
	async whenIdle(): Promise<void> {
		const active = this.active;
		if (!active) return;
		await this.drainSampleChain(active, 32);
	}

	/** Drain enqueued work until chain identity stabilizes, with bounded recursion. */
	private async drainSampleChain(active: ActiveRoute, remaining: number): Promise<void> {
		const chain = active.sampleChain;
		await chain;
		if (this.active !== active || active.sampleChain === chain || remaining <= 1) return;
		await this.drainSampleChain(active, remaining - 1);
	}

	private remainingBudgetMs(active: ActiveRoute, cap = Number.POSITIVE_INFINITY): number {
		return Math.max(0, Math.min(cap, Math.ceil(active.deadlineAt - this.now())));
	}

	/** Coalesce all observer/fallback bursts into at most one rerun. */
	private enqueueSample(active: ActiveRoute): void {
		if (!this.isLive(active) || active.closing) return;
		if (active.sampleInFlight) {
			active.runAgain = true;
			return;
		}
		active.sampleInFlight = true;
		active.sampleChain = (async () => {
			do {
				active.runAgain = false;
				await this.runSample(active, this.remainingBudgetMs(active, this.candidateTimeoutMs));
			} while (this.isLive(active) && !active.closing && active.runAgain);
		})()
			.catch(() => undefined)
			.finally(() => {
				active.sampleInFlight = false;
			});
	}

	/** Hard-stop current generation after its bounded sample, then final-extract once. */
	private beginHardStop(active: ActiveRoute): void {
		if (!this.isLive(active) || active.closing) return;
		active.closing = true;
		active.runAgain = false;
		this.teardown(active);
		active.sampleChain = active.sampleChain
			.catch(() => undefined)
			.then(() => this.runSample(active, this.remainingBudgetMs(active, 500), true))
			.catch(() => undefined)
			.then(() => {
				if (this.isLive(active)) this.complete(active, 'timeout');
			});
	}

	/**
	 * Begin sampling for a route. Cancels any prior session. Returns generation.
	 * Same pathname+productId re-enter is a new generation (caller decides when).
	 */
	enterRoute(input: {
		pathname: string;
		productId: string;
		surface: GameSurface;
		slug?: string;
		locale?: string;
		/** Override only for this route (background refresh finishes before worker attempt timeout). */
		maxDurationMs?: number;
	}): number {
		this.cancel();
		const generation = ++this.generation;
		const enteredAt = this.now();
		const maxDurationMs = input.maxDurationMs ?? this.maxDurationMs;
		const active: ActiveRoute = {
			generation,
			productId: input.productId,
			pathname: input.pathname,
			surface: input.surface,
			slug: input.slug ?? '',
			locale: input.locale,
			timers: [],
			observer: null,
			debounceTimer: null,
			done: false,
			sampleChain: Promise.resolve(),
			sampleInFlight: false,
			runAgain: false,
			closing: false,
			loadControllers: new Set(),
			enteredAt,
			deadlineAt: enteredAt + maxDurationMs,
			maxDurationMs,
			persistenceSucceeded: false,
			completedNotified: false,
			primarySampleCompleted: false,
			recoveryControllers: new Set(),
			htmlRecoveryAttempted: false,
			catalogRecoveryAttempted: false,
		};
		this.active = active;

		const debouncedSample = (): void => {
			if (!this.isLive(active)) return;
			if (active.debounceTimer != null) this.cancelTimer(active.debounceTimer);
			active.debounceTimer = this.schedule(() => {
				active.debounceTimer = null;
				this.enqueueSample(active);
			}, this.debounceMs);
		};

		// Install observer + timers BEFORE the immediate sample so early-complete
		// (after poster+name) can tear every resource down.
		try {
			const root = this.document.documentElement ?? this.document.body;
			if (root) {
				active.observer = this.observe(root, debouncedSample);
			}
		} catch {
			/* observer unavailable */
		}

		// Fallbacks strictly before hard stop. delay === maxDuration would
		// duplicate the hard-stop final sample — skip those.
		for (const delay of this.fallbackDelaysMs) {
			if (delay >= active.maxDurationMs) continue;
			const timer = this.schedule(() => this.enqueueSample(active), delay);
			active.timers.push(timer);
		}

		// Hard stop drops queued reruns, lets current deadline-bounded sample settle,
		// then permits one final extraction with at most 500ms remaining budget.
		const stopTimer = this.schedule(() => this.beginHardStop(active), active.maxDurationMs);
		active.timers.push(stopTimer);

		// Immediate sample (serialized through the chain).
		this.enqueueSample(active);

		return generation;
	}

	/** Cancel current session without advancing generation. */
	cancel(): void {
		const active = this.active;
		if (!active) return;
		active.done = true;
		active.closing = true;
		active.runAgain = false;
		this.teardown(active);
		this.active = null;
	}

	/** True when generation still owns the active session. */
	isLiveGeneration(generation: number): boolean {
		return this.active != null && !this.active.done && this.active.generation === generation;
	}

	private isLive(active: ActiveRoute): boolean {
		return this.active === active && !active.done && active.generation === this.generation;
	}

	private complete(active: ActiveRoute, reason: MetadataSessionCompleteReason): void {
		// Natural completion only (poster / hard-stop). cancel() never calls this.
		if (!this.isLive(active) || active.completedNotified) return;
		active.done = true;
		active.closing = true;
		active.runAgain = false;
		active.completedNotified = true;
		this.teardown(active);
		try {
			this.onComplete?.({
				reason,
				productId: active.productId,
				generation: active.generation,
				persistenceSucceeded: active.persistenceSucceeded,
				...(active.bestPersistedImageKind ? { bestImageKind: active.bestPersistedImageKind } : {}),
			});
		} catch {
			/* onComplete must not break session teardown */
		}
	}

	private abortCandidateLoads(active: ActiveRoute): void {
		for (const controller of active.loadControllers) controller.abort();
		active.loadControllers.clear();
	}

	private teardown(active: ActiveRoute): void {
		this.abortCandidateLoads(active);
		for (const controller of active.recoveryControllers) controller.abort();
		active.recoveryControllers.clear();
		if (active.debounceTimer != null) this.cancelTimer(active.debounceTimer);
		active.debounceTimer = null;
		for (const timer of active.timers) this.cancelTimer(timer);
		active.timers = [];
		try {
			active.observer?.disconnect();
		} catch {
			/* ignore */
		}
		active.observer = null;
	}

	/**
	 * True when extracted identity still matches the prior product's fingerprint
	 * (stale SPA paint of previous game header). Different image with same title
	 * is NOT stale. Truly identical same-title/art SKUs stay suppressed only
	 * during the transition grace window, then may be accepted.
	 */
	private isStalePriorFingerprint(
		active: ActiveRoute,
		nameNorm: string,
		imageUrl: string,
	): boolean {
		const prior = this.lastAccepted;
		if (!prior) return false;
		if (prior.productId === active.productId) return false;
		// Need a real name (or art) to match against prior identity.
		if (nameNorm.length === 0 && imageUrl.length === 0) return false;

		const nameMatches =
			nameNorm.length > 0 && prior.nameNorm.length > 0 && nameNorm === prior.nameNorm;
		const imageMatches =
			imageUrl.length > 0 &&
			prior.imageUrl.length > 0 &&
			canonicalImageFingerprintUrl(imageUrl) === canonicalImageFingerprintUrl(prior.imageUrl);

		// Suppress only while fingerprint equals prior product fingerprint.
		// Name alone is not enough: different art with same title may proceed.
		// Matching name without art (or matching art without name) still looks
		// like prior paint when product changed.
		const looksLikePrior =
			(nameMatches && (imageUrl.length === 0 || imageMatches)) ||
			(imageMatches && (nameNorm.length === 0 || nameMatches));

		if (!looksLikePrior) return false;

		// Every prior-fingerprint match expires after transition grace. Otherwise a
		// stale header with only name or only art can suppress a route indefinitely.
		return this.now() - active.enteredAt < this.transitionGraceMs;
	}

	/** Settles on signal abort even when injected loader ignores AbortSignal. */
	private loadCandidate(
		candidate: GameMetadataCatalogCandidate,
		signal: AbortSignal,
	): Promise<MetadataImageLoadResult | null> {
		return new Promise((resolve) => {
			let settled = false;
			const settle = (result: MetadataImageLoadResult | null): void => {
				if (settled) return;
				settled = true;
				signal.removeEventListener('abort', onAbort);
				resolve(result);
			};
			const onAbort = (): void => settle(null);
			if (signal.aborted) {
				settle(null);
				return;
			}
			signal.addEventListener('abort', onAbort, { once: true });
			try {
				Promise.resolve(this.loadImage(candidate, signal)).then(settle, () => settle(null));
			} catch {
				settle(null);
			}
		});
	}

	/** Wait every eligible route-bound candidate, or bounded timeout; failed/late art is excluded. */
	private async resolveCandidateImage(
		active: ActiveRoute,
		extracted: ExtractedGameMetadata,
		timeoutMs: number,
	): Promise<ExtractedGameMetadata> {
		const candidates = extracted.candidates;
		if (!candidates?.length) return extracted;
		const controller = new AbortController();
		active.loadControllers.add(controller);
		const loaded = new Map<GameMetadataCatalogCandidate, MetadataImageLoadResult>();
		const tasks = candidates.map((candidate) => {
			const dimensions =
				candidate.loaded && candidate.width && candidate.height
					? Promise.resolve({ width: candidate.width, height: candidate.height })
					: this.loadCandidate(candidate, controller.signal);
			return dimensions.then((result) => {
				if (result) loaded.set(candidate, result);
			});
		});
		const allLoaded = Promise.all(tasks);
		const bounded = this.remainingBudgetMs(active, Math.max(0, timeoutMs));
		let timer: unknown;
		try {
			if (bounded === 0) {
				controller.abort();
			} else {
				const finished = await Promise.race([
					allLoaded.then(() => true),
					new Promise<false>((resolve) => {
						timer = this.schedule(() => resolve(false), bounded);
					}),
				]);
				if (!finished) controller.abort();
			}
			// Abort-aware wrappers settle immediately even if an injected loader hangs.
			await allLoaded;
			const winner = candidates.find((candidate) => {
				const dimensions = loaded.get(candidate);
				return (
					dimensions !== undefined &&
					dimensionsValid(candidate.kind, dimensions.width, dimensions.height)
				);
			});
			return {
				...extracted,
				image: winner ? { url: winner.url, kind: winner.kind } : null,
			};
		} finally {
			if (timer !== undefined) this.cancelTimer(timer);
			active.loadControllers.delete(controller);
		}
	}

	/** Settles when route teardown aborts even if an injected fetch ignores its signal. */
	private fetchRecoveryWithAbort(
		input: RequestInfo | URL,
		init: RequestInit,
		signal: AbortSignal,
	): Promise<Response | null> {
		return new Promise((resolve) => {
			let settled = false;
			const settle = (response: Response | null): void => {
				if (settled) return;
				settled = true;
				signal.removeEventListener('abort', onAbort);
				resolve(response);
			};
			const onAbort = (): void => settle(null);
			if (signal.aborted) {
				settle(null);
				return;
			}
			signal.addEventListener('abort', onAbort, { once: true });
			try {
				this.fetchRecovery(input, init).then(settle, () => settle(null));
			} catch {
				settle(null);
			}
		});
	}

	private async recoverCandidates(active: ActiveRoute): Promise<ExtractedGameMetadata | null> {
		if (!this.isLive(active) || active.closing || active.surface !== 'play-preview') return null;
		const canonicalUrl = buildGameRouteUrl('play-preview', active.productId, { slug: active.slug });
		if (canonicalUrl && !active.htmlRecoveryAttempted) {
			active.htmlRecoveryAttempted = true;
			const controller = new AbortController();
			active.recoveryControllers.add(controller);
			try {
				const response = await this.fetchRecoveryWithAbort(
					canonicalUrl,
					{
						credentials: 'same-origin',
						cache: 'no-store',
						redirect: 'manual',
						signal: controller.signal,
					},
					controller.signal,
				);
				if (controller.signal.aborted || !this.isLive(active) || active.closing) {
					discardRecoveryResponse(response);
					return null;
				}
				if (response && !isValidRecoveryResponse(response, canonicalUrl, 'html')) {
					discardRecoveryResponse(response);
				} else if (response) {
					const html = await readBoundedResponseText(
						response,
						CANONICAL_HTML_MAX_BYTES,
						controller.signal,
					);
					if (controller.signal.aborted || !this.isLive(active) || active.closing) return null;
					const recovered = recoveryCandidatesFromSsrRecords(
						this.parseSsrHtml(html ?? ''),
						active.productId,
						'ssr',
					);
					if (recovered.candidates.length)
						return {
							name: recovered.name,
							surface: active.surface,
							locale: active.locale,
							image: null,
							candidates: recovered.candidates,
						};
				}
			} catch {
				/* bounded recovery failure falls through */
			} finally {
				active.recoveryControllers.delete(controller);
			}
		}
		if (active.catalogRecoveryAttempted) return null;
		active.catalogRecoveryAttempted = true;
		const catalogUrl = displayCatalogRequestUrl(active.productId, active.locale);
		if (!catalogUrl) return null;
		const controller = new AbortController();
		active.recoveryControllers.add(controller);
		try {
			const response = await this.fetchRecoveryWithAbort(
				catalogUrl,
				{
					credentials: 'omit',
					cache: 'no-store',
					redirect: 'manual',
					signal: controller.signal,
				},
				controller.signal,
			);
			if (!response || controller.signal.aborted) {
				discardRecoveryResponse(response);
				return null;
			}
			if (!isValidRecoveryResponse(response, catalogUrl, 'json')) {
				discardRecoveryResponse(response);
				return null;
			}
			const payload = await readBoundedResponseText(
				response,
				DISPLAY_CATALOG_MAX_BYTES,
				controller.signal,
			);
			const recovered = parseDisplayCatalogCandidates(
				payload ?? '',
				active.productId,
				active.locale,
			);
			return recovered.candidates.length
				? {
						name: recovered.name,
						surface: active.surface,
						locale: active.locale,
						image: null,
						candidates: recovered.candidates,
					}
				: null;
		} catch {
			return null;
		} finally {
			active.recoveryControllers.delete(controller);
		}
	}

	/**
	 * Run one serialized sample for `active`. Awaits image candidates then onSample.
	 * Poster early-completes only after explicit successful persistence.
	 */
	private async runSample(
		active: ActiveRoute,
		candidateTimeoutMs = this.candidateTimeoutMs,
		allowClosing = false,
	): Promise<void> {
		if (!this.isLive(active) || (active.closing && !allowClosing)) return;

		const dom = this.buildDom(this.document);
		let extracted = this.extract(
			dom,
			{
				productId: active.productId,
				slug: active.slug || undefined,
				locale: active.locale,
			},
			active.surface,
		);
		const requiresLoader = extracted.candidates?.some(
			(candidate) => !candidate.loaded || !candidate.width || !candidate.height,
		);
		if (requiresLoader) {
			extracted = await this.resolveCandidateImage(active, extracted, candidateTimeoutMs);
			if (!this.isLive(active) || (active.closing && !allowClosing)) return;
		}
		// Initial document_start extraction gets first claim on local DOM/SSR.
		// Recovery is a later observer/fallback sample, never first empty paint.
		if (!extracted.image && !active.closing && active.primarySampleCompleted) {
			const recovered = await this.recoverCandidates(active);
			if (!this.isLive(active) || (active.closing && !allowClosing)) return;
			if (recovered) {
				extracted = await this.resolveCandidateImage(active, recovered, candidateTimeoutMs);
				if (!this.isLive(active) || (active.closing && !allowClosing)) return;
			}
		}

		const nameNorm = normalizeGameTitle(extracted.name);
		const imageUrl = extracted.image?.url ?? '';
		const staleHeader = this.isStalePriorFingerprint(active, nameNorm, imageUrl);

		if (staleHeader) {
			// Previous game's h1/header still painted for the new product.
			// Touch/slug/surface may still flow; never accept name/image yet.
			extracted = {
				...extracted,
				name: '',
				image: null,
			};
		}

		// Seed last-accepted identity BEFORE awaiting handler so a slow commit
		// mid-navigation still blocks the old h1/art on the next product.
		// Retain non-blank identity evidence before awaiting persistence. A same-product
		// transient blank title/art sample must never weaken prior route protection.
		if (!staleHeader && (nameNorm.length > 0 || imageUrl.length > 0)) {
			const prior = this.lastAccepted;
			const sameProductPrior = prior?.productId === active.productId ? prior : undefined;
			this.lastAccepted = {
				productId: active.productId,
				nameNorm: nameNorm || sameProductPrior?.nameNorm || '',
				imageUrl: imageUrl || sameProductPrior?.imageUrl || '',
			};
		}

		// Any later coalesced rerun may recover only after this local extraction ran.
		active.primarySampleCompleted = true;

		let persisted = false;
		try {
			const result = await Promise.resolve(
				this.onSample({
					generation: active.generation,
					productId: active.productId,
					pathname: active.pathname,
					surface: active.surface,
					extracted,
					slug: active.slug,
					locale: active.locale,
				}),
			);
			// Non-boolean (legacy/void) treated as failure — must be explicit true.
			persisted = result === true;
		} catch {
			persisted = false;
		}

		if (!this.isLive(active) || (active.closing && !allowClosing)) return;

		// Completion distinguishes durable no-image sampling from storage failure.
		if (persisted) active.persistenceSucceeded = true;
		// Track best successfully persisted image kind for refresh/onComplete.
		if (persisted && extracted.image?.kind) {
			const kind = extracted.image.kind;
			if (
				!active.bestPersistedImageKind ||
				imageKindRank(kind) > imageKindRank(active.bestPersistedImageKind)
			) {
				active.bestPersistedImageKind = kind;
			}
		}

		// Early stop only after successful settled commit of name + poster.
		// Failed mutation keeps observer/retries live (and bridge keeps touch pending).
		if (persisted && !staleHeader && extracted.name.trim() && extracted.image?.kind === 'poster') {
			this.complete(active, 'poster');
		}
	}
}

/** Build observe-seen-game fields from a metadata sample (no touch flag). */
export function observationFromSample(
	sample: MetadataSample,
): Omit<SeenGameObservation, 'touchLastSeen'> {
	const name = sample.extracted.name.trim();
	const imageUrl = sample.extracted.image?.url;
	const imageKind = sample.extracted.image?.kind;
	return {
		...(name ? { name } : {}),
		...(sample.slug ? { slug: sample.slug } : {}),
		...(imageUrl ? { imageUrl } : {}),
		...(imageKind ? { imageKind } : {}),
		surface: sample.surface,
		...(sample.extracted.locale ? { locale: sample.extracted.locale } : {}),
	};
}

/**
 * Whether applying observation would change durable metadata fields
 * (ignoring lastSeen). Used to suppress no-op writes after touch completed.
 */
export function observationChangesMetadata(
	existing: SeenGame | undefined,
	observation: Omit<SeenGameObservation, 'touchLastSeen'> & { touchLastSeen?: boolean },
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
