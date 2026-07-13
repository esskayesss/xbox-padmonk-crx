// Background metadata refresh coordinator.
// Options callers supply productId only. Worker builds trusted URLs, owns the
// temporary tab lifecycle, and never closes pre-existing user tabs.

import { buildRefreshAttemptOrder, type RefreshAttempt } from '../content/game-metadata';
import { imageKindRank } from '../core/game-art';
import type { GameImageKind, GameSurface } from '../core/game-surfaces';
import type { SeenGame } from '../core/profiles';
import { REFRESH_URL_HINT } from '../shared/game-metadata-refresh-protocol';
import type {
	RefreshChangedField,
	RefreshGameMetadataReport,
	RefreshGameMetadataResult,
	WhoamiRefreshContext,
} from '../shared/game-metadata-refresh-protocol';

export const REFRESH_SESSION_MARKER_PREFIX = 'refresh-job:';
const MAX_CLEANUP_RETRIES = 3;
const CLEANUP_RETRY_BASE_MS = 250;

export interface RefreshSessionMarker {
	jobId: string;
	productId: string;
	tabId: number;
	createdAt: number;
	/** Surface currently loaded, persisted across service-worker restarts. */
	attemptSurface: GameSurface;
	/** Active attempt generation; older persisted markers predate this field. */
	attemptIndex: number;
}

export interface RefreshTabsApi {
	create(createProperties: { url: string; active: boolean }): Promise<{ id?: number }>;
	update(tabId: number, updateProperties: { url: string }): Promise<unknown>;
	remove(tabId: number): Promise<void>;
}

export interface RefreshSessionApi {
	get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
	set(items: Record<string, unknown>): Promise<void>;
	remove(keys: string | string[]): Promise<void>;
}

export interface RefreshScheduler {
	schedule(callback: () => void, delayMs: number): unknown;
	cancel(timer: unknown): void;
}

export interface GameMetadataRefreshDeps {
	tabs: RefreshTabsApi;
	session: RefreshSessionApi;
	scheduler: RefreshScheduler;
	/** Fresh durable seenGames lookup (worker revalidates every request). */
	readSeenGame: (productId: string) => Promise<SeenGame | undefined>;
	/** Per-surface attempt budget (default 15s). */
	attemptTimeoutMs?: number;
	/** Hard total budget across attempts (default 30s). */
	totalTimeoutMs?: number;
	now?: () => number;
	createJobId?: () => string;
	/** Chrome "tab not found" errors clear a marker; other removal errors retain it for retry. */
	isMissingTabError?: (error: unknown) => boolean;
}

interface ActiveJob {
	jobId: string;
	productId: string;
	/** Tab created exclusively for this job; only this tab may be closed. */
	createdTabId: number | null;
	attempts: RefreshAttempt[];
	attemptIndex: number;
	changed: Set<RefreshChangedField>;
	hadImage: boolean;
	/** Best refresh art across surfaces; quality order is poster > tile > hero. */
	bestImageKind?: GameImageKind;
	promise: Promise<RefreshGameMetadataResult>;
	resolve: (result: RefreshGameMetadataResult) => void;
	attemptTimer: unknown | null;
	totalTimer: unknown | null;
	settled: boolean;
	/** True once about:blank tab is registered and navigation started. */
	started: boolean;
	/** Serialize session writes so an old async marker cannot win over fallback. */
	markerWriteChain: Promise<void>;
	/** True only after session storage acknowledged an ownership marker for this tab. */
	markerPersisted: boolean;
	/** Bounded retry state for cleanup when neither marker nor tab removal succeeded. */
	cleanupRetryTimer: unknown | null;
	cleanupRetryCount: number;
}

function sessionMarkerKey(tabId: number): string {
	return `${REFRESH_SESSION_MARKER_PREFIX}${tabId}`;
}

/** Add reserved classification hint without exposing a job identifier or secret. */
export function refreshAttemptUrl(url: string): string {
	try {
		const parsed = new URL(url);
		parsed.searchParams.set(REFRESH_URL_HINT, '1');
		return parsed.toString();
	} catch {
		// Attempt URLs come from trusted builders; preserve malformed input for caller failure.
		return url;
	}
}

export function parseRefreshSessionMarker(value: unknown): RefreshSessionMarker | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	if (typeof raw.jobId !== 'string' || raw.jobId.length === 0) return null;
	if (typeof raw.productId !== 'string' || raw.productId.length === 0) return null;
	if (typeof raw.tabId !== 'number' || !Number.isFinite(raw.tabId) || raw.tabId < 0) return null;
	if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) return null;
	if (raw.attemptSurface !== 'xbox-play' && raw.attemptSurface !== 'play-preview') return null;
	// Keep old markers recoverable: only live jobs rely on the attempt generation.
	const attemptIndex = raw.attemptIndex == null ? 0 : raw.attemptIndex;
	if (typeof attemptIndex !== 'number' || !Number.isInteger(attemptIndex) || attemptIndex < 0)
		return null;
	return {
		jobId: raw.jobId,
		productId: raw.productId,
		tabId: raw.tabId,
		createdAt: raw.createdAt,
		attemptSurface: raw.attemptSurface,
		attemptIndex,
	};
}

/** Default Chrome classifier. Injectable because browser wording is not stable. */
export function isMissingRefreshTabError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /tab.*(?:not found|does not exist)|no tab with id/i.test(message);
}

function unionChanged(
	target: Set<RefreshChangedField>,
	fields: readonly RefreshChangedField[],
): void {
	for (const field of fields) target.add(field);
}

function resultFromJob(job: ActiveJob): RefreshGameMetadataResult {
	// Only a trusted image from this refresh session counts. Existing durable
	// artwork and name-only updates must never mask a current no-cover result.
	if (!job.hadImage) return { status: 'no-cover' };
	if (job.changed.size > 0) {
		return { status: 'updated', changed: [...job.changed] };
	}
	return { status: 'current' };
}

/**
 * Injectable coordinator: one in-flight job per productId (coalesced), race-free
 * temp-tab creation (about:blank → register → update), session markers for SW restart.
 */
export class GameMetadataRefreshCoordinator {
	private readonly tabs: RefreshTabsApi;
	private readonly session: RefreshSessionApi;
	private readonly scheduler: RefreshScheduler;
	private readonly readSeenGame: (productId: string) => Promise<SeenGame | undefined>;
	private readonly attemptTimeoutMs: number;
	private readonly totalTimeoutMs: number;
	private readonly now: () => number;
	private readonly createJobId: () => string;
	private readonly isMissingTabError: (error: unknown) => boolean;

	private readonly byProductId = new Map<string, ActiveJob>();
	private readonly byJobId = new Map<string, ActiveJob>();
	private readonly byTabId = new Map<number, ActiveJob>();

	constructor(deps: GameMetadataRefreshDeps) {
		this.tabs = deps.tabs;
		this.session = deps.session;
		this.scheduler = deps.scheduler;
		this.readSeenGame = deps.readSeenGame;
		this.attemptTimeoutMs = deps.attemptTimeoutMs ?? 15_000;
		this.totalTimeoutMs = deps.totalTimeoutMs ?? 30_000;
		this.now = deps.now ?? (() => Date.now());
		this.createJobId =
			deps.createJobId ??
			(() => {
				try {
					return crypto.randomUUID();
				} catch {
					return `refresh-${this.now()}-${Math.random().toString(36).slice(2)}`;
				}
			});
		this.isMissingTabError = deps.isMissingTabError ?? isMissingRefreshTabError;
	}

	/** Top-frame whoami context from live job, or persisted marker after SW restart. */
	async getWhoamiContext(
		tabId: number,
		frameId: number,
	): Promise<WhoamiRefreshContext | undefined> {
		if (frameId !== 0) return undefined;
		const job = this.byTabId.get(tabId);
		if (job && !job.settled && job.started) {
			const attempt = job.attempts[job.attemptIndex];
			if (attempt) {
				return { jobId: job.jobId, productId: job.productId, attemptSurface: attempt.surface };
			}
		}
		try {
			const marker = parseRefreshSessionMarker(
				(await this.session.get(sessionMarkerKey(tabId)))[sessionMarkerKey(tabId)],
			);
			return marker
				? {
						jobId: marker.jobId,
						productId: marker.productId,
						attemptSurface: marker.attemptSurface,
					}
				: undefined;
		} catch {
			return undefined;
		}
	}

	/** Coalesced Options refresh for one productId. */
	async requestRefresh(productId: string): Promise<RefreshGameMetadataResult> {
		const existing = this.byProductId.get(productId);
		if (existing && !existing.settled) return existing.promise;

		const game = await this.readSeenGame(productId);
		if (!game) {
			return { status: 'failed', message: 'Unknown product' };
		}

		// Re-check after await: another request may have started the same product.
		const raced = this.byProductId.get(productId);
		if (raced && !raced.settled) return raced.promise;

		const attempts = buildRefreshAttemptOrder(productId, game);
		if (attempts.length === 0) {
			return { status: 'failed', message: 'No refresh route available' };
		}

		let resolve!: (result: RefreshGameMetadataResult) => void;
		const promise = new Promise<RefreshGameMetadataResult>((res) => {
			resolve = res;
		});

		const job: ActiveJob = {
			jobId: this.createJobId(),
			productId,
			createdTabId: null,
			attempts,
			attemptIndex: 0,
			changed: new Set(),
			hadImage: false,
			promise,
			resolve,
			attemptTimer: null,
			totalTimer: null,
			settled: false,
			started: false,
			markerWriteChain: Promise.resolve(),
			markerPersisted: false,
			cleanupRetryTimer: null,
			cleanupRetryCount: 0,
		};

		this.byProductId.set(productId, job);
		this.byJobId.set(job.jobId, job);

		// Do not start total budget until owned tab is registered and its recovery
		// marker persists. Otherwise a timeout can leave a late, unmarked tab behind.
		void this.startJob(job).catch((error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			void this.finish(job, { status: 'failed', message: message || 'Refresh failed' });
		});

		return promise;
	}

	/** Cancel active product refresh and close only its worker-created tab. */
	cancelProduct(productId: string): void {
		const job = this.byProductId.get(productId);
		if (!job || job.settled) return;
		void this.finish(job, { status: 'failed', message: 'Refresh cancelled' });
	}

	/**
	 * Content-script completion report. Revalidates durable game authority after
	 * every await before accepting; a removed Mapping row can never return stale
	 * updated/current metadata.
	 */
	async handleReport(
		report: RefreshGameMetadataReport,
		sender: {
			tabId: number;
			frameId: number;
			productId: string | null;
			surface: GameSurface | null;
		},
	): Promise<boolean> {
		const job = this.byJobId.get(report.jobId);
		if (!this.matchesActiveReport(job, report, sender)) return false;

		let game: SeenGame | undefined;
		try {
			game = await this.readSeenGame(report.productId);
		} catch {
			if (this.matchesActiveReport(job, report, sender)) {
				await this.finish(job, { status: 'failed', message: 'Unable to verify game' });
				return true;
			}
			return false;
		}
		if (!this.matchesActiveReport(job, report, sender)) return false;
		if (!game) {
			await this.finish(job, { status: 'failed', message: 'Game no longer exists' });
			return true;
		}
		if (report.outcome === 'failed') {
			await this.finish(job, { status: 'failed', message: 'Metadata persistence failed' });
			return true;
		}

		unionChanged(job.changed, report.changed);
		if (report.hadImage) {
			job.hadImage = true;
			// imageKind was optional in early protocol versions. Treat absent as
			// terminal-quality for backward compatibility; explicit quality keeps seeking.
			const kind = report.imageKind ?? 'poster';
			if (imageKindRank(kind) > imageKindRank(job.bestImageKind)) job.bestImageKind = kind;
		}
		this.clearAttemptTimer(job);

		// Poster is terminal. Tile and hero are fallbacks; keep remaining surfaces
		// alive for higher-quality route-bound catalog art.
		if (job.bestImageKind === 'poster') {
			await this.finish(job, resultFromJob(job));
			return true;
		}

		await this.advanceOrFinish(job);
		return true;
	}

	private matchesActiveReport(
		job: ActiveJob | undefined,
		report: RefreshGameMetadataReport,
		sender: {
			tabId: number;
			frameId: number;
			productId: string | null;
			surface: GameSurface | null;
		},
	): job is ActiveJob {
		if (sender.frameId !== 0 || sender.productId !== report.productId) return false;
		if (!job || job.settled || job.productId !== report.productId) return false;
		if (job.createdTabId == null || job.createdTabId !== sender.tabId) return false;
		const attempt = job.attempts[job.attemptIndex];
		return !!attempt && sender.surface === attempt.surface && report.surface === attempt.surface;
	}

	/** Tab closed (user or cleanup). Fails the owning job if still active. */
	handleTabRemoved(tabId: number): void {
		const job = this.byTabId.get(tabId);
		if (!job) {
			// Still clear any leftover marker for this tab id.
			void this.clearMarker(tabId);
			return;
		}
		// Tab is gone — ownership can now be released even when cleanup was retrying.
		this.releaseTabOwnership(job, tabId);
		void this.clearMarker(tabId);
		if (!job.settled) {
			void this.finish(job, {
				status: 'failed',
				message: 'Refresh tab closed',
			});
		}
	}

	/**
	 * On worker startup: remove tabs tracked by stale session markers and clear
	 * markers. Pending Options requests fail on restart; cleanup is the requirement.
	 */
	async cleanupStaleMarkers(): Promise<void> {
		let all: Record<string, unknown>;
		// Snapshot failure is unsafe to hide: caller must retry before new jobs start.
		all = await this.session.get(null);
		const cleanupTasks: Promise<void>[] = [];
		for (const [key, value] of Object.entries(all)) {
			if (!key.startsWith(REFRESH_SESSION_MARKER_PREFIX)) continue;
			cleanupTasks.push(
				(async (): Promise<void> => {
					const marker = parseRefreshSessionMarker(value);
					// Malformed marker cannot name a tab; clear it independently.
					if (!marker) {
						await this.session.remove(key).catch(() => undefined);
						return;
					}
					try {
						await this.tabs.remove(marker.tabId);
						await this.clearMarker(marker.tabId);
					} catch (error) {
						// Missing means cleanup has already succeeded. Other failure retains marker.
						if (this.isMissingTabError(error)) await this.clearMarker(marker.tabId);
					}
				})(),
			);
		}
		await Promise.all(cleanupTasks);
	}

	/** Test/introspection: active job for product, if any. */
	getActiveJob(
		productId: string,
	): { jobId: string; tabId: number | null; surface?: GameSurface } | null {
		const job = this.byProductId.get(productId);
		if (!job || job.settled) return null;
		return {
			jobId: job.jobId,
			tabId: job.createdTabId,
			surface: job.attempts[job.attemptIndex]?.surface,
		};
	}

	private async startJob(job: ActiveJob): Promise<void> {
		if (job.settled) return;

		// Race-free create: inactive about:blank first, then register, mark, navigate.
		const tab = await this.tabs.create({ url: 'about:blank', active: false });
		const tabId = tab.id;
		if (typeof tabId !== 'number') throw new Error('Failed to create refresh tab');
		// Cancellation can win while tab creation awaited. This tab was created
		// exclusively for job, so it is safe to close before any marker/register work.
		if (job.settled) {
			try {
				await this.tabs.remove(tabId);
			} catch {
				/* no marker exists; Chrome will handle a missing/already-closed tab */
			}
			return;
		}

		// Register before awaiting marker persistence. Any late settlement now cleans
		// through cleanupCreatedTab, which preserves/re-writes a recovery marker first.
		job.createdTabId = tabId;
		this.byTabId.set(tabId, job);
		const initialAttempt = job.attempts[job.attemptIndex];
		if (!initialAttempt) throw new Error('No refresh route available');
		await this.persistMarker(job, tabId, job.attemptIndex, initialAttempt);
		if (job.settled || job.createdTabId !== tabId) {
			await this.cleanupCreatedTab(job);
			return;
		}

		job.totalTimer = this.scheduler.schedule(() => {
			void this.finish(job, { status: 'timeout', message: 'Refresh timed out' });
		}, this.totalTimeoutMs);
		job.started = true;
		await this.navigateCurrentAttempt(job);
	}

	private isCurrentAttempt(
		job: ActiveJob,
		tabId: number,
		attemptIndex: number,
		attempt: RefreshAttempt,
	): boolean {
		return (
			!job.settled &&
			job.createdTabId === tabId &&
			job.attemptIndex === attemptIndex &&
			job.attempts[attemptIndex] === attempt
		);
	}

	private persistMarker(
		job: ActiveJob,
		tabId: number,
		attemptIndex: number,
		attempt: RefreshAttempt,
	): Promise<void> {
		const write = job.markerWriteChain.then(async () => {
			await this.session.set({
				[sessionMarkerKey(tabId)]: {
					jobId: job.jobId,
					productId: job.productId,
					tabId,
					createdAt: this.now(),
					attemptSurface: attempt.surface,
					attemptIndex,
				} satisfies RefreshSessionMarker,
			});
			job.markerPersisted = true;
		});
		// Keep later marker recovery possible after a failed write.
		job.markerWriteChain = write.catch(() => undefined);
		return write;
	}

	private async restoreCurrentMarker(job: ActiveJob): Promise<void> {
		const tabId = job.createdTabId;
		const attempt = tabId == null ? undefined : job.attempts[job.attemptIndex];
		if (tabId == null || !attempt || job.settled) return;
		await this.persistMarker(job, tabId, job.attemptIndex, attempt);
	}

	private async restoreCurrentAttempt(job: ActiveJob): Promise<void> {
		const tabId = job.createdTabId;
		const attempt = tabId == null ? undefined : job.attempts[job.attemptIndex];
		if (tabId == null || !attempt || job.settled) return;
		await this.persistMarker(job, tabId, job.attemptIndex, attempt);
		if (this.isCurrentAttempt(job, tabId, job.attemptIndex, attempt)) {
			await this.tabs.update(tabId, { url: refreshAttemptUrl(attempt.url) });
		}
	}

	private async navigateCurrentAttempt(job: ActiveJob): Promise<void> {
		if (job.settled || job.createdTabId == null) return;
		const tabId = job.createdTabId;
		const attemptIndex = job.attemptIndex;
		const attempt = job.attempts[attemptIndex];
		if (!attempt) {
			void this.finish(job, resultFromJob(job));
			return;
		}

		this.clearAttemptTimer(job);
		try {
			// Every continuation is stamped. A slow previous marker/update may not
			// navigate over a newer fallback attempt or arm its timer afterward.
			await this.persistMarker(job, tabId, attemptIndex, attempt);
			if (!this.isCurrentAttempt(job, tabId, attemptIndex, attempt)) {
				await this.restoreCurrentMarker(job);
				return;
			}
			await this.tabs.update(tabId, { url: refreshAttemptUrl(attempt.url) });
			if (!this.isCurrentAttempt(job, tabId, attemptIndex, attempt)) {
				await this.restoreCurrentAttempt(job);
				return;
			}
			job.attemptTimer = this.scheduler.schedule(() => {
				void this.onAttemptTimeout(job, tabId, attemptIndex, attempt);
			}, this.attemptTimeoutMs);
		} catch (error) {
			if (!this.isCurrentAttempt(job, tabId, attemptIndex, attempt)) return;
			const message = error instanceof Error ? error.message : String(error);
			void this.finish(job, {
				status: 'failed',
				message: message || 'Failed to open refresh page',
			});
		}
	}

	private async onAttemptTimeout(
		job: ActiveJob,
		tabId: number,
		attemptIndex: number,
		attempt: RefreshAttempt,
	): Promise<void> {
		if (!this.isCurrentAttempt(job, tabId, attemptIndex, attempt)) return;
		job.attemptTimer = null;
		// No report within budget: treat as no-image for this surface and advance.
		await this.advanceOrFinish(job);
	}

	private async advanceOrFinish(job: ActiveJob): Promise<void> {
		if (job.settled) return;
		const next = job.attemptIndex + 1;
		if (next < job.attempts.length) {
			job.attemptIndex = next;
			await this.navigateCurrentAttempt(job);
			return;
		}
		void this.finish(job, resultFromJob(job));
	}

	private async finish(job: ActiveJob, result: RefreshGameMetadataResult): Promise<void> {
		if (job.settled) return;
		job.settled = true;
		this.clearAttemptTimer(job);
		if (job.totalTimer != null) {
			this.scheduler.cancel(job.totalTimer);
			job.totalTimer = null;
		}

		await this.cleanupCreatedTab(job);

		// Cleanup can outlive a replacement job for this product. Never let old
		// async completion erase current job ownership.
		if (this.byProductId.get(job.productId) === job) this.byProductId.delete(job.productId);
		if (this.byJobId.get(job.jobId) === job) this.byJobId.delete(job.jobId);

		job.resolve(result);
	}

	private async cleanupCreatedTab(job: ActiveJob): Promise<void> {
		const tabId = job.createdTabId;
		if (tabId == null) return;
		const attempt = job.attempts[job.attemptIndex];
		// A pending fallback marker write must settle before removal/clear. Without
		// this barrier, a late write can recreate a marker after terminal cleanup.
		await job.markerWriteChain;
		// If no acknowledged marker exists, establish one before surrendering memory.
		// A failed write is not treated as durable merely because an older write ran.
		if (!job.markerPersisted && attempt) {
			try {
				await this.persistMarker(job, tabId, job.attemptIndex, attempt);
			} catch {
				// Continue to removal: confirmed removal is independently safe.
			}
		}
		// persistMarker queues onto markerWriteChain; await it even if a prior marker
		// succeeded so every terminal clear is ordered after current writes.
		await job.markerWriteChain;
		try {
			await this.tabs.remove(tabId);
			this.releaseTabOwnership(job, tabId);
			await this.clearMarker(tabId);
			return;
		} catch (error) {
			if (this.isMissingTabError(error)) {
				this.releaseTabOwnership(job, tabId);
				await this.clearMarker(tabId);
				return;
			}
		}

		// Keep live ownership and recovery marker through bounded tab-remove retries.
		// Once exhausted, marker remains for startup recovery; unmarked tabs stay owned.
		this.scheduleCleanupRetry(job);
	}

	private scheduleCleanupRetry(job: ActiveJob): void {
		if (job.createdTabId == null || job.cleanupRetryTimer != null) return;
		if (job.cleanupRetryCount >= MAX_CLEANUP_RETRIES) {
			if (job.markerPersisted) {
				this.releaseTabOwnership(job, job.createdTabId);
			} else {
				console.error('padmonk: refresh cleanup retained unmarked tab ownership', job.createdTabId);
			}
			return;
		}
		const delay = CLEANUP_RETRY_BASE_MS * 2 ** job.cleanupRetryCount;
		job.cleanupRetryCount += 1;
		job.cleanupRetryTimer = this.scheduler.schedule(() => {
			job.cleanupRetryTimer = null;
			void this.cleanupCreatedTab(job);
		}, delay);
	}

	private releaseTabOwnership(job: ActiveJob, tabId: number): void {
		if (job.createdTabId !== tabId) return;
		job.createdTabId = null;
		if (this.byTabId.get(tabId) === job) this.byTabId.delete(tabId);
		if (job.cleanupRetryTimer != null) {
			this.scheduler.cancel(job.cleanupRetryTimer);
			job.cleanupRetryTimer = null;
		}
	}

	private async clearMarker(tabId: number): Promise<void> {
		try {
			await this.session.remove(sessionMarkerKey(tabId));
		} catch {
			/* best effort */
		}
	}

	private clearAttemptTimer(job: ActiveJob): void {
		if (job.attemptTimer != null) {
			this.scheduler.cancel(job.attemptTimer);
			job.attemptTimer = null;
		}
	}
}

/** Production chrome.tabs adapter (create/update/remove; no tabs permission required). */
export function chromeRefreshTabsApi(): RefreshTabsApi {
	return {
		create(createProperties) {
			return new Promise((resolve, reject) => {
				try {
					chrome.tabs.create(createProperties, (tab) => {
						const err = chrome.runtime.lastError;
						if (err) {
							reject(new Error(err.message));
							return;
						}
						resolve(tab ?? {});
					});
				} catch (error) {
					reject(error);
				}
			});
		},
		update(tabId, updateProperties) {
			return new Promise((resolve, reject) => {
				try {
					chrome.tabs.update(tabId, updateProperties, (tab) => {
						const err = chrome.runtime.lastError;
						if (err) {
							reject(new Error(err.message));
							return;
						}
						resolve(tab);
					});
				} catch (error) {
					reject(error);
				}
			});
		},
		remove(tabId) {
			return new Promise((resolve, reject) => {
				try {
					chrome.tabs.remove(tabId, () => {
						const err = chrome.runtime.lastError;
						if (err) {
							reject(new Error(err.message));
							return;
						}
						resolve();
					});
				} catch (error) {
					reject(error);
				}
			});
		},
	};
}

/** Production chrome.storage.session adapter for refresh markers. */
export function chromeRefreshSessionApi(): RefreshSessionApi {
	return {
		get(keys) {
			return new Promise((resolve, reject) => {
				try {
					chrome.storage.session.get(keys ?? null, (items) => {
						const err = chrome.runtime.lastError;
						if (err) {
							reject(new Error(err.message));
							return;
						}
						resolve(items ?? {});
					});
				} catch (error) {
					reject(error);
				}
			});
		},
		set(items) {
			return new Promise((resolve, reject) => {
				try {
					chrome.storage.session.set(items, () => {
						const err = chrome.runtime.lastError;
						if (err) {
							reject(new Error(err.message));
							return;
						}
						resolve();
					});
				} catch (error) {
					reject(error);
				}
			});
		},
		remove(keys) {
			return new Promise((resolve, reject) => {
				try {
					chrome.storage.session.remove(keys, () => {
						const err = chrome.runtime.lastError;
						if (err) {
							reject(new Error(err.message));
							return;
						}
						resolve();
					});
				} catch (error) {
					reject(error);
				}
			});
		},
	};
}

export function browserRefreshScheduler(): RefreshScheduler {
	return {
		schedule: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
		cancel: (timer) => globalThis.clearTimeout(timer as number),
	};
}
