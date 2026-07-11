function readImportFile(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(reader.error ?? new Error('Could not read profiles file'));
		reader.onabort = () => reject(reader.error ?? new Error('Could not read profiles file'));
		reader.readAsText(file);
	});
}

export interface SingleProfileImportStamp {
	activeProfileId: string;
	profileGeneration: number;
	globalsGeneration: number;
	uploadGeneration: number;
	wholeStoreGeneration: number;
}

/** File completion applies only to same Settings draft identity and revision. */
export function isCurrentSingleProfileImport(
	stamp: SingleProfileImportStamp,
	current: SingleProfileImportStamp,
): boolean {
	return (
		stamp.activeProfileId === current.activeProfileId &&
		stamp.profileGeneration === current.profileGeneration &&
		stamp.globalsGeneration === current.globalsGeneration &&
		stamp.uploadGeneration === current.uploadGeneration &&
		stamp.wholeStoreGeneration === current.wholeStoreGeneration
	);
}

export interface SingleProfileImportCallbacks<Stamp> {
	begin(): Stamp | null;
	isCurrent(stamp: Stamp): boolean;
	apply(text: string): void;
	onInvalidJson(error: unknown): void;
	onInvalidFile(error: unknown): void;
}

/** Options-owned single-profile import transaction; child only selects one File. */
export class SingleProfileImportController<Stamp> {
	constructor(private readonly callbacks: SingleProfileImportCallbacks<Stamp>) {}

	importText(text: string): void {
		const stamp = this.callbacks.begin();
		if (!stamp) return;
		try {
			this.callbacks.apply(text);
		} catch (error) {
			this.callbacks.onInvalidJson(error);
		}
	}

	async importFile(file: File): Promise<void> {
		const stamp = this.callbacks.begin();
		if (!stamp) return;
		try {
			const text = await readImportFile(file);
			if (this.callbacks.isCurrent(stamp)) this.callbacks.apply(text);
		} catch (error) {
			if (this.callbacks.isCurrent(stamp)) this.callbacks.onInvalidFile(error);
		}
	}
}
