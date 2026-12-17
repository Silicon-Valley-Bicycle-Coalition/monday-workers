// Settings for the Wrangler bundler, which cf uses for this Worker (it does not use Vite).
// Every mode serves the same folder.
import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
	assetsDirectory: "./public",
});
