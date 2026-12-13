import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

// Use the local, self-contained Mermaid distribution. Check its embedded
// dependencies too (Rollup can't inspect the contents of a raw import).
export default defineConfig({
  plugins: [
    {
      name: "offline-editor",
      buildStart() {
        const lock = readFileSync("package-lock.json", "utf8");
        const renderer = readFileSync(
          "node_modules/mermaid/dist/mermaid.min.js",
          "utf8",
        );
        if (/elkjs/i.test(lock + renderer))
          this.error("Forbidden layout dependency");
        if (
          /https?:\/\/(?:cdn\.|unpkg\.|cdnjs\.|jsdelivr\.|fonts\.google)/i.test(
            renderer,
          )
        )
          this.error("Remote asset in offline renderer");
      },
      resolveId(id) {
        if (/^elkjs(?:\/|$)/i.test(id)) this.error("Forbidden layout import");
      },
      generateBundle(_, bundle) {
        for (const item of Object.values(bundle)) {
          const data =
            item.type === "chunk"
              ? Object.keys(item.modules).join() + item.code
              : item.source;
          if (/elkjs/i.test(String(data)))
            this.error("Forbidden layout code in " + item.fileName);
        }
      },
    },
  ],
});
