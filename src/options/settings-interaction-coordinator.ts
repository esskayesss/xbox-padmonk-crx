/** Structural mutations defer storage authority until command ACK and rereads settle. */
export class StructuralMutationCoordinator<T> {
	private active = false;
	private deferred: T | null = null;

	begin(): boolean {
		if (this.active) return false;
		this.active = true;
		return true;
	}

	defer(authority: T): void {
		if (this.active) this.deferred = authority;
	}

	finish(): T | null {
		if (!this.active) return null;
		this.active = false;
		const deferred = this.deferred;
		this.deferred = null;
		return deferred;
	}
}
