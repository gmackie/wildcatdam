// Wrangler runs this before local development and deployment. Keep the editor
// on the same origin as the HMI, with the licenses of its bundled dependencies.
import { readFile, writeFile } from "node:fs/promises";
import { build } from "esbuild";

const result = await build({
  entryPoints: ["studio/st-editor.js"],
  platform: "browser", format: "esm", target: "es2022",
  bundle: true, minify: true, metafile: true, write: false,
});
const packages = new Set();
for (const file of Object.keys(result.metafile.inputs)) {
  const root = file.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1];
  if (root) packages.add(root);
}
const licenses = await Promise.all(Array.from(packages, async name =>
  name + "\n" + await readFile("node_modules/" + name + "/LICENSE", "utf8")));
await writeFile("public/st-editor.js", result.outputFiles[0].text + "\n/*!\n" + licenses.join("\n") + "*/\n");
