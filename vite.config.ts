// modified by the Agentless Inbox project from Agentic Inbox (20260417.48039bb)
// Copyright (c) 2026 Cloudflare, Inc.
// Original material licensed under the Apache 2.0 license found in LICENSES/Apache-2.0.txt or at:
//     https://opensource.org/licenses/Apache-2.0

import { reactRouter } from "@react-router/dev/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";
import metadata from "./package.json";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";

function distributionNotices(): Plugin {
  return {
    name: "distribution-notices",
    apply: "build",
    generateBundle(_, bundle) {
      const packages = new Set(["node_modules/tailwindcss"]);
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        for (const [id, info] of Object.entries(chunk.modules)) {
          const dir = id.replaceAll("\\", "/").match(/^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)/)?.[1];
          if (info.renderedLength && dir && existsSync(join(dir, "package.json"))) packages.add(dir);
        }
      }
      const read = (file: string) => readFileSync(file, "utf8");
      const notices = [read("NOTICE"), read("LICENSE"), read("LICENSES/Apache-2.0.txt")];
      for (const dir of [...packages].sort()) {
        const { name, version, license } = JSON.parse(read(join(dir, "package.json")));
        const files = readdirSync(dir).filter((file) => /^(license|licence|notice|copying)(\.(md|txt))?$/i.test(file));
        if (!files.length && !["Apache-2.0", "MIT OR Apache-2.0"].includes(license)) this.error(`Missing license for ${name}`);
        notices.push(`${name} ${version} (${license})`, ...files.map((file) => read(join(dir, file))));
      }
      this.emitFile({ type: "asset", fileName: "legal.txt", source: notices.join("\n\n") });
    },
  };
}

process.env.X_LOCAL_EXPLORER ??= "false";
const react = ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "react-dom", "react-router"];
const browser = ["@cloudflare/kumo", "@phosphor-icons/react", "@tanstack/react-query", "dompurify", "postal-mime", "zustand",
  "@tiptap/core", ...Object.keys(metadata.dependencies).filter((name) => name.startsWith("@tiptap/"))];

export default defineConfig(({ command, mode }) => ({
  resolve: { dedupe: ["react", "react-dom", "react-router"] },
  server: { host: "127.0.0.1", watch: { ignored: ["**/.react-router/**", "**/build/**", "**/tests/**"] } },
  optimizeDeps: {
    include: [...react, "react-dom/client", "react-router/dom", ...browser],
  },
  environments: {
    ssr: {
      optimizeDeps: {
        include: [...react, "react-dom/server"],
      },
    },
  },
  plugins: [
    cloudflare({
      viteEnvironment: { name: "ssr" },
      ...(command === "serve" && mode === "test" ? { remoteBindings: false, persistState: false, inspectorPort: false } : {}),
    }),
    distributionNotices(),
    {
      name: "exclude-preview-secrets",
      apply: "build",
      enforce: "post",
      generateBundle: { order: "post", handler(_, bundle) {
        for (const file of Object.keys(bundle)) {
          if (/(^|\/)(\.env|\.dev\.vars)(\.|$)/.test(file)) delete bundle[file];
        }
      } },
    },
    tailwindcss(),
    reactRouter(),
    tsconfigPaths(),
  ],
}));
