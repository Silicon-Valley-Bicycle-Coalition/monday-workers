// Settings for the Wrangler bundler, which cf uses for this Worker (it does not use Vite).
// Modes match cloudflare.config.ts.
import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig((ctx) => {
	switch (ctx.mode) {
		// No --mode (cf deploy, cf dev, cf workers types) is production; "test" is Vitest's mode.
		case undefined:
		case "production":
		case "test": {
			return {
				uploadSourceMaps: true,
			};
		}
		case "sandbox": {
			return {
				uploadSourceMaps: true,
			};
		}
		case "writer": {
			return {
				uploadSourceMaps: true,
			};
		}
		case "writer-sandbox": {
			return {
				uploadSourceMaps: true,
			};
		}
		case "local": {
			return {
			};
		}
		default: {
			throw new Error(`wrangler.config.ts has no mode "${ctx.mode}". Leave --mode off for production, or use --mode sandbox or writer or writer-sandbox or local.`);
		}
	}
});
