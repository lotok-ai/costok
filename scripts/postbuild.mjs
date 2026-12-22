import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const rootDir = new URL("..", import.meta.url).pathname;

mkdirSync(join(rootDir, "dist", "esm"), { recursive: true });
mkdirSync(join(rootDir, "dist", "cjs"), { recursive: true });

writeFileSync(
  join(rootDir, "dist", "esm", "package.json"),
  `${JSON.stringify({ type: "module" }, null, 2)}\n`,
  "utf8",
);
writeFileSync(
  join(rootDir, "dist", "cjs", "package.json"),
  `${JSON.stringify({ type: "commonjs" }, null, 2)}\n`,
  "utf8",
);

chmodSync(join(rootDir, "dist", "esm", "cli.js"), 0o755);
process.stdout.write("OK: postbuild wrote dist/{esm,cjs}/package.json and marked dist/esm/cli.js executable.\n");
