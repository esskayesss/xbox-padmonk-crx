/** Existing coordinator operations used to consume deferred authority atomically. */
export interface DeferredAuthorityCoordinator {
	begin(): boolean;
	finish(): unknown | null;
}

/**
 * Final worker reread is structural command authority. Deferred broadcasts before
 * it are superseded; deferred broadcasts after it remain queued for revision-aware
 * adoption during caller finalization.
 */
export async function rereadStructuralAuthority<T>(
	coordinator: DeferredAuthorityCoordinator,
	reread: () => Promise<T>,
): Promise<T> {
	const authority = await reread();
	coordinator.finish();
	coordinator.begin();
	return authority;
}
