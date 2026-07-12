/**
 * Monotonic explicit-selection generation for one content-script tab.
 * A resolver captures a generation before its awaits; it may only publish/write
 * session state if no later explicit overlay selection occurred.
 */
export class SelectionCoordinator {
	private generation = 0;

	beginResolution(): number {
		return this.generation;
	}

	recordExplicitSelection(): number {
		this.generation += 1;
		return this.generation;
	}

	canCommitResolution(resolutionGeneration: number): boolean {
		return resolutionGeneration === this.generation;
	}

	/**
	 * A stale resolve must not be terminal. Repeat against current pathname until
	 * no explicit selection supersedes its captured generation.
	 */
	async resolveUntilStable<T>(resolve: (generation: number) => Promise<T>): Promise<T> {
		for (;;) {
			const generation = this.beginResolution();
			const result = await resolve(generation);
			if (this.canCommitResolution(generation)) return result;
		}
	}
}
