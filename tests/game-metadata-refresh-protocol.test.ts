import { describe, expect, it, vi } from 'vitest';
import {
	canonicalizeRefreshProductId,
	isRefreshGameMetadataResult,
	isWhoamiRefreshContext,
	parseRefreshGameMetadataReport,
	parseRefreshGameMetadataRequest,
	REFRESH_GAME_METADATA,
	REFRESH_GAME_METADATA_REPORT,
	refreshGameMetadata,
	refreshGameMetadataRequest,
} from '../src/shared/game-metadata-refresh-protocol';

const PRODUCT_ID = '9n872nbw5xg5';
const CANONICAL_ID = '9N872NBW5XG5';

describe('game metadata refresh protocol', () => {
	it('canonicalizes exact product IDs and rejects malformed values', () => {
		expect(canonicalizeRefreshProductId(` ${PRODUCT_ID} `)).toBe(CANONICAL_ID);
		expect(canonicalizeRefreshProductId('not-an-id')).toBeNull();
		expect(canonicalizeRefreshProductId(42)).toBeNull();
		expect(refreshGameMetadataRequest(PRODUCT_ID)).toEqual({
			__padmonk: REFRESH_GAME_METADATA,
			productId: CANONICAL_ID,
		});
		expect(() => refreshGameMetadataRequest('bad')).toThrow('Invalid product id');
	});

	it('parses only exact refresh requests', () => {
		expect(
			parseRefreshGameMetadataRequest({
				__padmonk: REFRESH_GAME_METADATA,
				productId: PRODUCT_ID,
			}),
		).toEqual({ __padmonk: REFRESH_GAME_METADATA, productId: CANONICAL_ID });
		expect(
			parseRefreshGameMetadataRequest({
				__padmonk: REFRESH_GAME_METADATA,
				productId: PRODUCT_ID,
				extra: true,
			}),
		).toBeNull();
		expect(parseRefreshGameMetadataRequest({ __padmonk: REFRESH_GAME_METADATA })).toBeNull();
	});

	it('parses exact reports, canonicalizes IDs, dedupes changed fields', () => {
		const parsed = parseRefreshGameMetadataReport({
			__padmonk: REFRESH_GAME_METADATA_REPORT,
			jobId: 'job-1',
			productId: PRODUCT_ID,
			surface: 'xbox-play',
			outcome: 'completed',
			changed: ['cover', 'cover', 'surface'],
			hadImage: true,
			imageKind: 'poster',
		});
		expect(parsed).toEqual({
			__padmonk: REFRESH_GAME_METADATA_REPORT,
			jobId: 'job-1',
			productId: CANONICAL_ID,
			surface: 'xbox-play',
			outcome: 'completed',
			changed: ['cover', 'surface'],
			hadImage: true,
			imageKind: 'poster',
		});
		expect(
			parseRefreshGameMetadataReport({
				__padmonk: REFRESH_GAME_METADATA_REPORT,
				jobId: 'job-1',
				productId: CANONICAL_ID,
				surface: 'xbox-play',
				outcome: 'completed',
				changed: ['locale'],
				hadImage: false,
			}),
		).toBeNull();
		expect(
			parseRefreshGameMetadataReport({
				__padmonk: REFRESH_GAME_METADATA_REPORT,
				jobId: 'job-1',
				productId: CANONICAL_ID,
				surface: 'xbox-play',
				outcome: 'completed',
				changed: [],
				hadImage: false,
				forged: true,
			}),
		).toBeNull();
	});

	it('accepts hero reports and rejects unknown image kinds', () => {
		expect(
			parseRefreshGameMetadataReport({
				__padmonk: REFRESH_GAME_METADATA_REPORT,
				jobId: 'job-hero',
				productId: CANONICAL_ID,
				surface: 'xbox-play',
				outcome: 'completed',
				changed: [],
				hadImage: true,
				imageKind: 'hero',
			}),
		).toMatchObject({ imageKind: 'hero' });
		expect(
			parseRefreshGameMetadataReport({
				__padmonk: REFRESH_GAME_METADATA_REPORT,
				jobId: 'job-bad',
				productId: CANONICAL_ID,
				surface: 'xbox-play',
				outcome: 'completed',
				changed: [],
				hadImage: true,
				imageKind: 'banner',
			}),
		).toBeNull();
	});

	it('accepts exact failed reports without caller-controlled error fields', () => {
		expect(
			parseRefreshGameMetadataReport({
				__padmonk: REFRESH_GAME_METADATA_REPORT,
				jobId: 'job-1',
				productId: CANONICAL_ID,
				surface: 'xbox-play',
				outcome: 'failed',
			}),
		).toMatchObject({ outcome: 'failed' });
		expect(
			parseRefreshGameMetadataReport({
				__padmonk: REFRESH_GAME_METADATA_REPORT,
				jobId: 'job-1',
				productId: CANONICAL_ID,
				surface: 'xbox-play',
				outcome: 'failed',
				message: 'forged',
			}),
		).toBeNull();
	});

	it('accepts only exact canonical result and whoami shapes', () => {
		expect(isRefreshGameMetadataResult({ status: 'updated', changed: ['cover'] })).toBe(true);
		expect(isRefreshGameMetadataResult({ status: 'current' })).toBe(true);
		expect(isRefreshGameMetadataResult({ status: 'no-cover' })).toBe(true);
		expect(isRefreshGameMetadataResult({ status: 'updated', changed: [] })).toBe(false);
		expect(isRefreshGameMetadataResult({ status: 'timeout' })).toBe(false);
		expect(
			isWhoamiRefreshContext({
				jobId: 'job',
				productId: CANONICAL_ID,
				attemptSurface: 'play-preview',
			}),
		).toBe(true);
		expect(
			isWhoamiRefreshContext({
				jobId: 'job',
				productId: PRODUCT_ID,
				attemptSurface: 'play-preview',
			}),
		).toBe(false);
	});

	it('client canonicalizes outbound ID and rejects malformed worker result', async () => {
		const sendMessage = vi.fn().mockResolvedValue({ status: 'current' });
		(globalThis as unknown as { chrome: unknown }).chrome = {
			runtime: { sendMessage, lastError: undefined },
		};
		await expect(refreshGameMetadata(PRODUCT_ID)).resolves.toEqual({ status: 'current' });
		expect(sendMessage).toHaveBeenCalledWith({
			__padmonk: REFRESH_GAME_METADATA,
			productId: CANONICAL_ID,
		});
		sendMessage.mockResolvedValueOnce({ status: 'updated', changed: [] });
		await expect(refreshGameMetadata(CANONICAL_ID)).resolves.toEqual({
			status: 'failed',
			message: 'Invalid refresh response',
		});
		sendMessage.mockRejectedValueOnce(new Error('Worker unavailable'));
		await expect(refreshGameMetadata(CANONICAL_ID)).resolves.toEqual({
			status: 'failed',
			message: 'Worker unavailable',
		});
	});
});
