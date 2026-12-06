import { buildGameDetailsUrl, buildGameLaunchUrl } from '../core/game-route';
import type { SeenGame } from '../core/profiles';

/** Stable user-facing game detail URL. Never returns a launch route. */
export function gameDetailsUrl(productId: string, game: SeenGame): string | null {
	return buildGameDetailsUrl(productId, game);
}

/** Launch always targets stable xbox.com; stored surface is display metadata only. */
export function gameLaunchUrl(productId: string, game: SeenGame): string | null {
	return buildGameLaunchUrl('xbox-play', productId, game);
}
