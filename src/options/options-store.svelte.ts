// One shared Options authority store. Options.svelte owns the single instance:
// one worker read, one storage subscription, one `pending` flag that serializes
// every authority action (saves, structural edits, imports, mapping rows).
// Worker mutations return committed state, so an action is simply
// send -> adopt response.state; failures record the error and re-read authority
// so optimistic UI rolls back.
import { baseLocale, type Locale } from '../core/i18n';
import type { ProfilesMutationCommand, ProfilesState } from '../core/profiles';
import {
	importProfiles,
	mutateProfiles,
	readProfilesAuthority,
	type ProfilesMutationResponse,
} from '../shared/profiles-mutation-client';
import {
	isAuthorityAdvance,
	onProfilesChanged,
	type ProfilesChangeInfo,
} from '../shared/profiles-storage';

export interface OptionsStoreDeps {
	read(): Promise<ProfilesState>;
	mutate(command: ProfilesMutationCommand): Promise<ProfilesMutationResponse>;
	importState(state: ProfilesState): Promise<ProfilesMutationResponse>;
	subscribe(cb: (state: ProfilesState, info: ProfilesChangeInfo) => void): () => void;
}

export type AuthorityResult = { ok: true; state: ProfilesState } | { ok: false; error: string };

export interface AdoptOptions {
	/** Storage was wiped and reseeded: adopt even though the revision restarted. */
	reset?: boolean;
}

export interface ActionOptions {
	/** Record a failure in the shared `error` banner (default true). */
	reportError?: boolean;
}

const defaultDeps: OptionsStoreDeps = {
	read: readProfilesAuthority,
	mutate: mutateProfiles,
	importState: importProfiles,
	subscribe: onProfilesChanged,
};

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export class OptionsStore {
	state = $state.raw<ProfilesState | null>(null);
	error = $state<string | null>(null);
	pending = $state(false);
	readonly ready = $derived(this.state !== null);
	readonly locale: Locale = $derived(this.state?.globals.locale ?? baseLocale);

	readonly #deps: OptionsStoreDeps;
	readonly #listeners = new Set<(state: ProfilesState) => void>();

	constructor(deps: Partial<OptionsStoreDeps> = {}) {
		this.#deps = { ...defaultDeps, ...deps };
	}

	/** Initial read + live subscription. Returns the teardown. */
	start(): () => void {
		const unsubscribe = this.#deps.subscribe((state, info) =>
			this.adopt(state, { reset: info.reset }),
		);
		void this.reread();
		return unsubscribe;
	}

	/** Synchronous notification after every adopted authority (drafts rebase here). */
	onAdopt(listener: (state: ProfilesState) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Adopt `next` when it advances observed authority, or unconditionally on a reset. */
	adopt(next: ProfilesState, { reset = false }: AdoptOptions = {}): boolean {
		if (!reset && !isAuthorityAdvance(this.state, next)) return false;
		this.state = next;
		for (const listener of this.#listeners) listener(next);
		return true;
	}

	async reread(): Promise<ProfilesState | null> {
		try {
			const state = await this.#deps.read();
			this.adopt(state);
			return state;
		} catch (error) {
			this.error = message(error);
			console.error('padmonk: options profiles read failed:', error);
			return null;
		}
	}

	mutate(command: ProfilesMutationCommand, options?: ActionOptions): Promise<AuthorityResult> {
		return this.#run(() => this.#deps.mutate(command), options);
	}

	/**
	 * Full-state import. Unlike other actions it does not require `ready`: when
	 * the initial read fails (empty local + corrupt Sync), importing a bundle is
	 * the recovery path, so only an in-flight action blocks it.
	 */
	importState(state: ProfilesState, options?: ActionOptions): Promise<AuthorityResult> {
		return this.#run(() => this.#deps.importState(state), options, false);
	}

	async #run(
		send: () => Promise<ProfilesMutationResponse>,
		{ reportError = true }: ActionOptions = {},
		requireReady = true,
	): Promise<AuthorityResult> {
		if (this.pending || (requireReady && !this.ready)) return { ok: false, error: 'busy' };
		this.pending = true;
		try {
			let response: ProfilesMutationResponse;
			try {
				response = await send();
			} catch (error) {
				response = { ok: false, error: message(error) };
			}
			if (!response.ok) {
				if (reportError) this.error = response.error;
				console.error('padmonk: options profiles mutation failed:', response.error);
				await this.reread();
				return { ok: false, error: response.error };
			}
			this.error = null;
			this.adopt(response.state);
			return { ok: true, state: response.state };
		} finally {
			this.pending = false;
		}
	}
}
