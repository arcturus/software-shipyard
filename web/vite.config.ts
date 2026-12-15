import { fileURLToPath } from "node:url";
import { defineConfig, type PluginOption } from "vite";
import react from "@vitejs/plugin-react";

// The mock API is only loaded when SHIPYARD_MOCK=1 (npm run dev:mock /
// preview:mock). It is a dev-server middleware, so it is never part of the
// production bundle.
export default defineConfig(async () => {
  const plugins: PluginOption[] = [react()];
  const useMock = process.env.SHIPYARD_MOCK === "1";
  if (useMock) {
    const { mockApi } = await import("./mock/plugin.ts");
    plugins.push(mockApi());
  }
  const proxy = useMock ? undefined : { "/api": "http://127.0.0.1:4780" };
  return {
    plugins,
    server: { host: "127.0.0.1", port: 5173, proxy },
    preview: { host: "127.0.0.1", port: 4173, proxy },
    build: {
      outDir: "dist",
      emptyOutDir: true,
      // The service worker needs a fixed name at the root, so its scope is the whole app.
      rollupOptions: {
        input: {
          main: fileURLToPath(new URL("index.html", import.meta.url)),
          sw: fileURLToPath(new URL("src/sw.ts", import.meta.url)),
        },
        output: { entryFileNames: (chunk: { name: string }) => (chunk.name === "sw" ? "sw.js" : "assets/[name]-[hash].js") },
      },
    },
  };
});
