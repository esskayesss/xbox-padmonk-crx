export interface BundleImportCallbacks<T> {
	hasDirtyDraft(): boolean;
	confirmDiscard(): boolean;
	beforeStart(): void;
	setPending(pending: boolean): void;
	reread(): Promise<T>;
	applyCurrent(authority: T): void;
	adoptImported(authority: T): void;
	parse(text: string): T;
	write(authority: T): Promise<boolean>;
	onInvalid(error: unknown): void;
	onWriteRejected(): void;
	onRefreshFailed(): void;
	onSaved(): void;
}

function readImportFile(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(reader.error ?? new Error('Could not read profiles file'));
		reader.onabort = () => reject(reader.error ?? new Error('Could not read profiles file'));
		reader.readAsText(file);
	});
}

/** Owns full destructive bundle-import transaction, including delayed file and storage events. */
export class BundleImportController<T> {
	private nextRequest = 0;
	private activeRequest: number | null = null;
	constructor(private readonly callbacks: BundleImportCallbacks<T>) {}

	get generation(): number {
		return this.nextRequest;
	}

	acceptStorageAuthority(authority: T): void {
		if (this.activeRequest !== null) return;
		this.callbacks.applyCurrent(authority);
	}

	async importFile(file: File): Promise<void> {
		if (this.activeRequest !== null) return;
		if (this.callbacks.hasDirtyDraft() && !this.callbacks.confirmDiscard()) {
			await this.rereadCurrent();
			return;
		}
		const request = ++this.nextRequest;
		this.activeRequest = request;
		this.callbacks.beforeStart();
		this.callbacks.setPending(true);
		try {
			let imported: T;
			try {
				imported = this.callbacks.parse(await readImportFile(file));
			} catch (error) {
				this.callbacks.onInvalid(error);
				await this.reconcileCurrent(request);
				return;
			}
			await this.writeAndSettle(request, imported);
		} finally {
			if (this.activeRequest === request) {
				this.activeRequest = null;
				this.callbacks.setPending(false);
			}
		}
	}

	private async rereadCurrent(): Promise<void> {
		if (this.activeRequest !== null) return;
		try {
			this.callbacks.applyCurrent(await this.callbacks.reread());
		} catch {
			// Retain local drafts when authority cannot be read.
		}
	}

	private async reconcileCurrent(request: number): Promise<void> {
		try {
			const authority = await this.callbacks.reread();
			if (this.activeRequest === request) {
				this.callbacks.applyCurrent(authority);
			}
		} catch {
			// Existing local draft remains safer than absent authority.
		}
	}

	private async writeAndSettle(request: number, imported: T): Promise<void> {
		try {
			if (!(await this.callbacks.write(imported))) {
				this.callbacks.onWriteRejected();
				await this.reconcileCurrent(request);
				return;
			}
			try {
				const authority = await this.callbacks.reread();
				if (this.activeRequest !== request) return;
				this.callbacks.adoptImported(authority);
				this.callbacks.onSaved();
			} catch {
				this.callbacks.onRefreshFailed();
			}
		} catch {
			this.callbacks.onWriteRejected();
			await this.reconcileCurrent(request);
		}
	}
}
