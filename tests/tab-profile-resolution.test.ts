import { describe, expect, it } from 'vitest';
import { explicitOverrideForDocument } from '../src/content/tab-profile-resolution';

describe('document-scoped explicit profile selection', () => {
	const explicit = {
		productId: 'GAME1',
		slug: 'halo',
		profileId: 'profile-b',
		documentToken: 'document-a',
		explicit: true,
	};

	it('keeps explicit selection through same-document SPA navigation', () => {
		expect(explicitOverrideForDocument(explicit, 'document-a', 'GAME1')).toBe('profile-b');
	});

	it('ignores stale explicit selection after full reload', () => {
		expect(explicitOverrideForDocument(explicit, 'document-b', 'GAME1')).toBeNull();
	});
});
