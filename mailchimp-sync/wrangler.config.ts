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
				// The stewardship emails' copy (src/stewardship/copy/*.md) is imported as text.
				rules: [
					{
						type: "Text",
						globs: [
							"**/*.md",
						],
						fallthrough: true,
					},
				],
				uploadSourceMaps: true,
			};
		}
		case "sandbox": {
			return {
				rules: [
					{
						type: "Text",
						globs: [
							"**/*.md",
						],
						fallthrough: true,
					},
				],
				uploadSourceMaps: true,
			};
		}
		default: {
			throw new Error(`wrangler.config.ts has no mode "${ctx.mode}". Leave --mode off for production, or use --mode sandbox.`);
		}
	}
});
