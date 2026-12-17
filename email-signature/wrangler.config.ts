// Settings for the Wrangler bundler, which cf uses for this Worker (it does not use Vite).
// Every mode uses the same settings.
import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
	uploadSourceMaps: true,
	assetsDirectory: "./public",
});
