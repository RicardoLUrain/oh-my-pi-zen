/**
 * zen fork update policy: `omp update` and the startup update banner follow the
 * npm `latest` dist-tag of `@ricardolurain/pi-coding-agent` and always install
 * through `bun install -g`. Names are literal `@ricardolurain/...` strings; the
 * publish-time rename only rewrites `@oh-my-pi/` and leaves these alone.
 */

export const ZEN_PACKAGE = "@ricardolurain/pi-coding-agent";
export const ZEN_NATIVES_PACKAGE = "@ricardolurain/pi-natives";

/** zen releases are always npm-installable; never switch to the upstream binary channel. */
export const ZEN_RELEASE_DIST = "npm";

/**
 * Route every install through bun. Brew, mise, Nix, npm and binary targets are
 * upstream distribution paths zen does not publish; `path` is dropped so a
 * failed install cannot fall back to the upstream build service.
 */
export function zenUpdateTarget<T extends { method: string }>(_detected: T | undefined): T | { method: "bun" } {
	return { method: "bun" };
}
