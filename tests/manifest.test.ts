import { describe, expect, it } from 'vitest';
import manifest from '../manifest.config';
import {
	CONTENT_SCRIPT_MATCHES,
	WEB_ACCESSIBLE_RESOURCE_MATCHES,
} from '../src/shared/surface-authorization';

type ManifestLike = {
	content_scripts?: Array<{ all_frames?: boolean; matches?: string[] }>;
	host_permissions?: string[];
	web_accessible_resources?: Array<{ matches?: string[]; resources?: string[] }>;
};

async function resolvedManifest(): Promise<ManifestLike> {
	return (await manifest) as unknown as ManifestLike;
}

describe('extension manifest URL coverage', () => {
	it('keeps both content worlds in every declared frame on identical surfaces', async () => {
		const resolved = await resolvedManifest();
		const scripts = resolved.content_scripts ?? [];
		expect(scripts).toHaveLength(2);
		for (const script of scripts) {
			expect(script.all_frames).toBe(true);
			expect(script.matches).toEqual(CONTENT_SCRIPT_MATCHES);
		}
	});

	it('allows web-accessible UI assets on play.xbox.com without a removed local font', async () => {
		const resolved = await resolvedManifest();
		const resources = resolved.web_accessible_resources ?? [];
		expect(resources).toHaveLength(1);
		expect(resources[0].matches).toEqual(WEB_ACCESSIBLE_RESOURCE_MATCHES);
		expect(resources.flatMap((resource) => resource.resources ?? [])).not.toContain(
			'assets/fonts/*.woff',
		);
	});

	it('does not request broad host permissions', async () => {
		const resolved = await resolvedManifest();
		expect(resolved.host_permissions ?? []).toEqual([]);
	});
});
