import { defineConfig } from "astro/config";
import react from "@astrojs/react";
import { readdir, readFile, writeFile } from "node:fs/promises";

// The API only accepts browser calls from its configured APP_ORIGIN, so development
// keeps a fixed port and passes /api on: to scripts/dev-api.ts, or to whatever NODERUNE_API names.
const api = process.env.NODERUNE_API ?? "http://127.0.0.1:8810";

/**
 * Connecting a wallet is the one thing nobody should wait for. Its scripts ask for each other in turn,
 * and every turn costs a trip to the server. Naming them all in the page makes it a single trip.
 */
const walletScriptsAtOnce = {
  name: "wallet-scripts-at-once",
  hooks: {
    "astro:build:done": async ({ dir }) => {
      const assets = new URL("_astro/", dir);
      const files = (await readdir(assets)).filter((f) => f.endsWith(".js"));
      const needs = async (file, seen = new Set()) => {
        if (seen.has(file)) return seen;
        seen.add(file);
        const code = await readFile(new URL(file, assets), "utf8");
        for (const [, next] of code.matchAll(/(?:from|import)\s*["'`]\.\/([^"'`]+\.js)/g))
          await needs(next, seen);
        return seen;
      };
      const first = (start) => {
        const found = files.filter((f) => f.startsWith(start));
        if (found.length !== 1) throw new Error(`expected one ${start} script, found ${found.length}`);
        return found[0];
      };
      const all = await needs(first("signin."), await needs(first("Base.astro_astro_type_script")));
      const links = [...all].map((f) => `<link rel="modulepreload" href="/_astro/${f}">`).join("");
      for (const f of await readdir(dir, { recursive: true })) {
        if (!f.endsWith(".html")) continue;
        const page = new URL(f.replaceAll("\\", "/"), dir);
        await writeFile(
          page,
          (await readFile(page, "utf8")).replace("</head>", () => `${links}</head>`),
        );
      }
    },
  },
};

export default defineConfig({
  site: "https://noderune.com",
  output: "static",
  integrations: [react(), walletScriptsAtOnce],
  devToolbar: { enabled: false },
  server: { host: "localhost", port: 5173 },
  vite: {
    server: { strictPort: true, proxy: { "/api": { target: api, changeOrigin: false } } },
    preview: { strictPort: true, proxy: { "/api": { target: api, changeOrigin: false } } },
  },
});
