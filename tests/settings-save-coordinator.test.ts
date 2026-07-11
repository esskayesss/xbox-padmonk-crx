import { describe, expect, it } from 'vitest';
import {
	SaveTransactionCoordinator,
	settleDraftSave,
} from '../src/options/settings-save-coordinator.js';

type Draft = { value: number; external: number };

function rebase(oldBase: Draft, draft: Draft, freshAuthority: Draft) {
	const nextDraft = {
		...freshAuthority,
		...(draft.value === oldBase.value ? {} : { value: draft.value }),
	};
	return {
		base: structuredClone(freshAuthority),
		draft: nextDraft,
		dirty: nextDraft.value !== freshAuthority.value,
	};
}

type BindingDraft = { bindings: Record<string, string>; external: string };

function rebaseBindings(oldBase: BindingDraft, draft: BindingDraft, freshAuthority: BindingDraft) {
	const nextDraft = structuredClone(freshAuthority);
	for (const input of new Set([...Object.keys(oldBase.bindings), ...Object.keys(draft.bindings)])) {
		if (oldBase.bindings[input] === draft.bindings[input]) continue;
		if (draft.bindings[input] === undefined) delete nextDraft.bindings[input];
		else nextDraft.bindings[input] = draft.bindings[input];
	}
	return {
		base: structuredClone(freshAuthority),
		draft: nextDraft,
		dirty: JSON.stringify(nextDraft.bindings) !== JSON.stringify(freshAuthority.bindings),
	};
}

describe('settings staged save coordinator', () => {
	it('failed save preserves base, draft, dirty state, and never reports success', () => {
		const current = {
			base: { value: 1, external: 1 },
			draft: { value: 2, external: 1 },
			generation: 4,
			dirty: true,
		};
		const settled = settleDraftSave(current, current.draft, 4, { ok: false }, rebase);

		expect(settled).toBe(current);
		expect(settled).toMatchObject({
			base: { value: 1, external: 1 },
			draft: { value: 2, external: 1 },
			dirty: true,
		});
	});

	it('three-way rebases post-submit edits without retaining unchanged authority fields', () => {
		const current = {
			base: { value: 1, external: 1 },
			draft: { value: 3, external: 1 },
			generation: 2,
			dirty: true,
		};
		const settled = settleDraftSave(
			current,
			{ value: 2, external: 1 },
			1,
			{ ok: true, authority: { value: 2, external: 2 } },
			rebase,
		);

		expect(settled).toEqual({
			base: { value: 2, external: 2 },
			draft: { value: 3, external: 2 },
			generation: 2,
			dirty: true,
		});
	});

	it('defers storage event before ACK, then applies same-field reversal after settlement', () => {
		const coordinator = new SaveTransactionCoordinator<Draft>();
		const submitted = { value: 2, external: 1 };
		const transaction = coordinator.begin(submitted);
		if (!transaction) throw new Error('expected transaction');
		submitted.value = 99; // transaction owns its own submitted snapshot
		coordinator.defer({ value: 1, external: 1 });

		const settled = settleDraftSave(
			{
				base: { value: 1, external: 1 },
				draft: { value: 1, external: 1 }, // local reversal while save awaits ACK
				generation: 2,
				dirty: true,
			},
			transaction.submitted,
			1,
			{ ok: true, authority: { value: 2, external: 1 } },
			rebase,
		);
		const deferred = coordinator.finish(transaction);
		if (!deferred) throw new Error('expected deferred authority');

		expect(transaction.submitted).toEqual({ value: 2, external: 1 });
		expect(settled).toMatchObject({ base: { value: 2, external: 1 }, draft: { value: 1 } });
		expect(deferred).toEqual({ value: 1, external: 1 });
		expect(rebase(settled.base, settled.draft, deferred).dirty).toBe(false);
	});

	it('rebases binding reversal onto external unrelated authority after ACK settlement', () => {
		const coordinator = new SaveTransactionCoordinator<BindingDraft>();
		const base = { bindings: { KeyA: 'left' }, external: 'base' };
		const submitted = { bindings: { KeyA: 'right' }, external: 'base' };
		const transaction = coordinator.begin(submitted);
		if (!transaction) throw new Error('expected transaction');
		const settled = settleDraftSave(
			{
				base,
				draft: base, // user reverses KeyA while save is pending
				generation: 2,
				dirty: true,
			},
			transaction.submitted,
			1,
			{
				ok: true,
				authority: { bindings: { KeyA: 'right', KeyB: 'external' }, external: 'fresh' },
			},
			rebaseBindings,
		);

		expect(settled.base.bindings).toEqual({ KeyA: 'right', KeyB: 'external' });
		expect(settled.draft.bindings).toEqual({ KeyA: 'left', KeyB: 'external' });
		expect(settled.dirty).toBe(true);
	});

	it('rejects overlapping saves and returns only newest deferred authority', () => {
		const coordinator = new SaveTransactionCoordinator<Draft>();
		const transaction = coordinator.begin({ value: 2, external: 1 });
		if (!transaction) throw new Error('expected transaction');
		expect(coordinator.pending).toBe(true);
		expect(coordinator.begin({ value: 3, external: 1 })).toBeNull();
		coordinator.defer({ value: 2, external: 2 });
		coordinator.defer({ value: 2, external: 3 });
		expect(coordinator.finish(transaction)).toEqual({ value: 2, external: 3 });
		expect(coordinator.pending).toBe(false);
	});

	it('failed save keeps dirty draft and consumes deferred authority safely', () => {
		const coordinator = new SaveTransactionCoordinator<Draft>();
		const transaction = coordinator.begin({ value: 2, external: 1 });
		if (!transaction) throw new Error('expected transaction');
		coordinator.defer({ value: 1, external: 2 });
		const current = {
			base: { value: 1, external: 1 },
			draft: { value: 2, external: 1 },
			generation: 1,
			dirty: true,
		};
		const unchanged = settleDraftSave(current, transaction.submitted, 1, { ok: false }, rebase);
		const deferred = coordinator.finish(transaction);
		if (!deferred) throw new Error('expected deferred authority');
		const rebased = rebase(unchanged.base, unchanged.draft, deferred);

		expect(unchanged).toBe(current);
		expect(rebased).toEqual({
			base: { value: 1, external: 2 },
			draft: { value: 2, external: 2 },
			dirty: true,
		});
		expect(coordinator.pending).toBe(false);
	});
});
