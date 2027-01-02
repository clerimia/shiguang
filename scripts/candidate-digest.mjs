import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

// Use logical paths so staging and release can compare their bundles.
export function candidateDigest(workerDir, webDir = "apps/web/dist") {
  const hash = createHash("sha256");
  for (const [name, dir, entry] of [
    ["worker", workerDir, "index.js"],
    ["web", webDir, "index.html"],
  ]) {
    const files = readdirSync(dir, { recursive: true })
      .map((file) => file.split(path.sep).join("/"))
      .sort();
    if (!files.includes(entry) || !statSync(path.join(dir, entry)).isFile())
      throw new Error(`Missing ${name} entry`);
    for (const file of files) {
      if (name === "worker" && (file === "README.md" || file.endsWith(".map"))) continue;
      const location = path.join(dir, file);
      if (!statSync(location).isFile()) continue;
      const digest = createHash("sha256").update(readFileSync(location)).digest("hex");
      hash.update(JSON.stringify([name, file, digest]) + "\n");
    }
  }
  return hash.digest("hex");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(candidateDigest(process.argv[2]) + "\n");
}
