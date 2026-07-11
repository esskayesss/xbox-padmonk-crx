export interface DraftSaveState<T> {
	base: T;
	draft: T;
	generation: number;
	dirty: boolean;
}

export type DraftSaveOutcome<T> = { ok: false } | { ok: true; authority: T };

export type DraftSaveRebase<T> = (
	oldBase: T,
	draft: T,
	freshAuthority: T,
) => Pick<DraftSaveState<T>, 'base' | 'draft' | 'dirty'>;

export interface SaveTransaction<T> {
	id: number;
	/** Immutable draft submitted when this transaction began. */
	submitted: T;
}

/**
 * Serializes global/profile saves. Storage broadcasts received while a save is
 * awaiting worker ACK + authoritative reread are retained, newest-only, until
 * draft settlement finishes.
 */
export class SaveTransactionCoordinator<Authority> {
	private nextId = 0;
	private active: SaveTransaction<unknown> | null = null;
	private deferred: Authority | null = null;

	get pending(): boolean {
		return this.active !== null;
	}

	begin<T>(submitted: T): SaveTransaction<T> | null {
		if (this.active) return null;
		const transaction = { id: ++this.nextId, submitted: structuredClone(submitted) };
		this.active = transaction;
		return transaction;
	}

	isCurrent(transaction: SaveTransaction<unknown>): boolean {
		return this.active?.id === transaction.id;
	}

	/** Latest broadcast wins; callers apply it only after save settlement. */
	defer(authority: Authority): void {
		if (this.active) this.deferred = authority;
	}

	/** Ends current save and returns deferred authority for post-settlement rebase. */
	finish(transaction: SaveTransaction<unknown>): Authority | null {
		if (!this.isCurrent(transaction)) return null;
		this.active = null;
		const deferred = this.deferred;
		this.deferred = null;
		return deferred;
	}
}

/**
 * Settles against worker-reread authority, preserving fields edited after this
 * transaction's submitted snapshot.
 */
export function settleDraftSave<T>(
	current: DraftSaveState<T>,
	submittedDraft: T,
	submittedGeneration: number,
	outcome: DraftSaveOutcome<T>,
	rebase: DraftSaveRebase<T>,
): DraftSaveState<T> {
	if (!outcome.ok) return current;

	const base = structuredClone(outcome.authority);
	if (current.generation === submittedGeneration) {
		return {
			base,
			draft: structuredClone(outcome.authority),
			generation: current.generation,
			dirty: false,
		};
	}

	return {
		...rebase(submittedDraft, current.draft, outcome.authority),
		generation: current.generation,
	};
}
