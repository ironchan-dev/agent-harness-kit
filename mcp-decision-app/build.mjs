import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TEMPLATE_PATH = path.join(__dirname, "src", "app.template.html");
const ENTRY_PATH = path.join(__dirname, "src", "app.ts");
const DIST_DIR = path.join(__dirname, "dist");
const OUT_HTML_PATH = path.join(DIST_DIR, "app.html");

async function main() {
  const [template, bundleResult] = await Promise.all([
    fs.readFile(TEMPLATE_PATH, "utf-8"),
    build({
      entryPoints: [ENTRY_PATH],
      bundle: true,
      write: false,
      format: "iife",
      platform: "browser",
      target: ["es2022"],
      minify: true,
      sourcemap: false,
      define: {
        "process.env.NODE_ENV": '"production"',
      },
    }),
  ]);

  if (!bundleResult.outputFiles?.length) {
    throw new Error("esbuild produced no output files");
  }

  const rawJs = bundleResult.outputFiles[0].text;
  const safeJs = rawJs.replace(/<\/(script)/gi, "<\\/$1");

  const marker = "<!-- __INLINE_JS__ -->";
  if (!template.includes(marker)) {
    throw new Error(`Missing placeholder ${marker} in ${TEMPLATE_PATH}`);
  }

  const finalHtml = template.replace(marker, () => `<script>\n${safeJs}\n</script>`);

  await fs.mkdir(DIST_DIR, { recursive: true });
  await fs.writeFile(OUT_HTML_PATH, finalHtml, "utf-8");

  const bytes = Buffer.byteLength(finalHtml, "utf-8");
  console.log(
    `Built ${OUT_HTML_PATH} (${(bytes / 1024).toFixed(1)} KiB, ${bytes} bytes)`,
  );
  if (bytes >= 1024 * 1024) {
    throw new Error(`Bundle exceeds 1 MiB limit: ${bytes} bytes`);
  }
}

main().catch((err) => {
  console.error("Build failed:", err);
  process.exit(1);
});
