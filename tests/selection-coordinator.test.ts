import { describe, expect, it } from 'vitest';
import { SelectionCoordinator } from '../src/content/selection-coordinator';

describe('bridge selection coordinator', () => {
	it('prevents an in-flight resolver from committing after newer explicit selection', () => {
		const coordinator = new SelectionCoordinator();
		const resolving = coordinator.beginResolution();

		coordinator.recordExplicitSelection();

		expect(coordinator.canCommitResolution(resolving)).toBe(false);
		expect(coordinator.canCommitResolution(coordinator.beginResolution())).toBe(true);
	});

	it('reruns invalidated async navigation resolution against current pathname', async () => {
		const coordinator = new SelectionCoordinator();
		let pathname = '/play/launch/old-product/old-slug';
		const resolvedPaths: string[] = [];
		let releaseOldResolve: () => void = () => undefined;
		const oldResolvePending = new Promise<void>((resolve) => (releaseOldResolve = resolve));

		const settledPromise = coordinator.resolveUntilStable(async () => {
			const observedPath = pathname;
			resolvedPaths.push(observedPath);
			if (resolvedPaths.length === 1) await oldResolvePending;
			return observedPath;
		});
		await Promise.resolve(); // first resolver has captured old route and is in flight
		pathname = '/play/launch/new-product/new-slug';
		coordinator.recordExplicitSelection();
		releaseOldResolve();

		expect(await settledPromise).toBe('/play/launch/new-product/new-slug');
		expect(resolvedPaths).toEqual([
			'/play/launch/old-product/old-slug',
			'/play/launch/new-product/new-slug',
		]);
	});
});
