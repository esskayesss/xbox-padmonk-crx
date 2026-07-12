/** Install synchronous final-write hooks before popup async initialization begins. */
type LifecycleTarget = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

type LifecycleDocument = LifecycleTarget & Pick<Document, 'visibilityState'>;

export interface PopupLifecycleTargets {
	windowTarget: LifecycleTarget;
	documentTarget: LifecycleDocument;
}

const browserTargets = (): PopupLifecycleTargets => ({
	windowTarget: window,
	documentTarget: document,
});

/**
 * Flush queued slider writes while extension popup realm still exists. Repeated
 * browser lifecycle signals are safe because coalescer `flushAll` is idempotent.
 */
export function registerPopupFlushLifecycle(
	flushAll: () => void,
	targets: PopupLifecycleTargets = browserTargets(),
): () => void {
	const flush = (): void => flushAll();
	const onVisibilityChange = (): void => {
		if (targets.documentTarget.visibilityState === 'hidden') flush();
	};

	targets.windowTarget.addEventListener('pagehide', flush);
	targets.windowTarget.addEventListener('beforeunload', flush);
	targets.documentTarget.addEventListener('visibilitychange', onVisibilityChange);

	return () => {
		targets.windowTarget.removeEventListener('pagehide', flush);
		targets.windowTarget.removeEventListener('beforeunload', flush);
		targets.documentTarget.removeEventListener('visibilitychange', onVisibilityChange);
	};
}
