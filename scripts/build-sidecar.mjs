/**
 * Builds the backend sidecar: one CommonJS bundle of sidecar/server.mjs,
 * injected into a copy of this Node binary as a single executable application,
 * saved as src-tauri/binaries/firn-backend-<target triple> for Tauri's externalBin.
 */
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { copyFileSync, chmodSync, mkdirSync, writeFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const OUT = "dist-sidecar";
const BIN_DIR = join("src-tauri", "binaries");
const isWin = process.platform === "win32";
const isMac = process.platform === "darwin";
const triple = process.env.TAURI_TARGET_TRIPLE || execFileSync("rustc", ["--print", "host-tuple"]).toString().trim();
// The Node to embed: an official, self-contained build. Some Linux distributions ship
// a small node that links libnode.so, which can't carry an embedded app.
const NODE = process.env.SEA_NODE || process.execPath;
if (statSync(NODE).size < 20 * 1024 * 1024) {
  throw new Error(`${NODE} is not a self-contained Node build; set SEA_NODE to one from nodejs.org.`);
}
const run = (cmd, args) => execFileSync(cmd, args, { stdio: "inherit", shell: isWin && cmd === "npx" });

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
mkdirSync(BIN_DIR, { recursive: true });

await build({
  entryPoints: ["sidecar/server.mjs"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  outfile: join(OUT, "server.cjs"),
  minify: true,
  legalComments: "none",
  logLevel: "warning",
});

writeFileSync(
  join(OUT, "sea-config.json"),
  JSON.stringify({ main: join(OUT, "server.cjs"), output: join(OUT, "sea.blob"), disableExperimentalSEAWarning: true, useCodeCache: true })
);
run(NODE, ["--experimental-sea-config", join(OUT, "sea-config.json")]);

const target = join(BIN_DIR, `firn-backend-${triple}${isWin ? ".exe" : ""}`);
copyFileSync(NODE, target);
chmodSync(target, 0o755);
if (isMac) run("codesign", ["--remove-signature", target]);
const postject = [target, "NODE_SEA_BLOB", join(OUT, "sea.blob"), "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"];
if (isMac) postject.push("--macho-segment-name", "NODE_SEA");
run("npx", ["postject", ...postject]);
if (isMac) run("codesign", ["--sign", "-", target]);
console.log(`Built ${target}`);
