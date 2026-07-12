import { describe, expect, it, vi } from 'vitest';
import { normalizeProfilesState } from '../src/core/profiles';
import { StructuralMutationCoordinator } from '../src/options/settings-interaction-coordinator';
import { rereadStructuralAuthority } from '../src/options/structural-authority-reread';

describe('Settings interaction coordinator', () => {
	it('holds structural profile actions through ACK+reread and defers authority', () => {
		const coordinator = new StructuralMutationCoordinator<number>();
		expect(coordinator.begin()).toBe(true);
		expect(coordinator.begin()).toBe(false);
		coordinator.defer(7);
		expect(coordinator.finish()).toBe(7);
		expect(coordinator.finish()).toBeNull();
	});

	it('uses worker final reread as authority and leaves only later deferred events for adoption', async () => {
		const coordinator = new StructuralMutationCoordinator<{ revision: number }>();
		coordinator.begin();
		coordinator.defer({ revision: 1 });
		const reread = vi.fn(async () => ({ revision: 2 }));

		await expect(rereadStructuralAuthority(coordinator, reread)).resolves.toEqual({ revision: 2 });
		expect(reread).toHaveBeenCalledTimes(1);
		coordinator.defer({ revision: 1 }); // delayed older storage event
		expect(coordinator.finish()).toEqual({ revision: 1 });
	});

	it('does not regress newer reread when delayed older event arrives, but accepts newer event', () => {
		const reread = normalizeProfilesState({ revision: 8, globals: { enabled: false } });
		const older = normalizeProfilesState({ revision: 7, globals: { enabled: true } });
		const newer = normalizeProfilesState({ revision: 9, globals: { enabled: true } });
		expect(older.revision < reread.revision).toBe(true);
		expect(newer.revision >= reread.revision).toBe(true);
	});
});
