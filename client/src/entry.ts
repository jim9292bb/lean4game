// The page's script: a game's download begins (wasm/early-start.ts), then the app loads.
// vite.config.ts names the app in the document, so nothing waits for this file to ask.
import { startEarly } from "./wasm/early-start";

void startEarly();
void import("./index");
