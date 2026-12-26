import { spawnSync } from "node:child_process";
import console from "node:console";
import process from "node:process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const tools = createRequire(createRequire(import.meta.url).resolve("wrangler"));
const esbuild = tools("esbuild");
const workerd = tools("workerd");

// The pnpm v3 store can contain the packages even when offline registry metadata
// is missing. Materialize a frozen graph only inside the disposable directory.
const graph = [
  [
    "ssh2@1.17.0",
    "wPldCk3asibAjQ/kziWQQt1Wh3PgDFpC0XpwclzKcdT1vql6KeYxf5LIt4nlFkUeR8WuphYMKqUA56X4rjbfgQ==",
    { asn1: "0.2.6", "bcrypt-pbkdf": "1.0.2" },
  ],
  [
    "asn1@0.2.6",
    "ix/FxPn0MDjeyJ7i/yoHGFt/EX6LyNbxSEhPPXODPL+KB0VPk86UYfL0lMdy+KCnv+fmvIzySwaK5COwqVbWTQ==",
    { "safer-buffer": "2.1.2" },
  ],
  [
    "safer-buffer@2.1.2",
    "YZo3K82SD7Riyi0E1EQPojLz7kpepnSQI9IyPbHHg1XXXevb5dJI7tpyN2ADxGcQbHG7vcyRHk0cbwqcQriUtg==",
  ],
  [
    "bcrypt-pbkdf@1.0.2",
    "qeFIXtP4MSoi6NLqO12WfqARWWuCKi2Rn/9hJLEmtB5yTNr9DqFWkJRCf2qShWzPeAMRnOgCrq0sg/KLv5ES9w==",
    { tweetnacl: "0.14.5" },
  ],
  [
    "tweetnacl@0.14.5",
    "KXXFFdAbFXY4geFIwoyNK+f5Z1b7swfXABfL7HXCmoIWMKU3dmS26672A4EeQtDzLKy7SXmfBu51JolvEKwtGA==",
  ],
];

function run(exe, args, cwd) {
  const result = spawnSync(exe, args, {
    cwd,
    stdio: "inherit",
    timeout: 30000,
    env: { ...process.env, COREPACK_ENABLE_NETWORK: "0", npm_config_offline: "true", CI: "true" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${args[0]} exited with ${result.status}`);
}

const dir = mkdtempSync(join(import.meta.dirname, ".offline-"));
try {
  const write = (file, data) => writeFileSync(join(dir, file), data);
  write("package.json", JSON.stringify({ private: true, dependencies: { ssh2: "1.17.0" } }));
  write(
    "pnpm-lock.yaml",
    JSON.stringify({
      lockfileVersion: "9.0",
      settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
      importers: { ".": { dependencies: { ssh2: { specifier: "1.17.0", version: "1.17.0" } } } },
      packages: Object.fromEntries(
        graph.map(([name, hash]) => [name, { resolution: { integrity: `sha512-${hash}` } }]),
      ),
      snapshots: Object.fromEntries(
        graph.map(([name, , dependencies]) => [name, { dependencies }]),
      ),
    }),
  );
  const install = [
    "install",
    "--ignore-workspace",
    "--offline",
    "--frozen-lockfile",
    "--ignore-scripts",
    "--no-optional",
  ];
  if (process.platform === "win32") run("cmd.exe", ["/d", "/c", "pnpm", ...install], dir);
  else run("pnpm", install, dir);
  console.log("workerd", workerd.version, "esbuild", esbuild.version);
  esbuild.buildSync({
    absWorkingDir: dir,
    entryPoints: [join(import.meta.dirname, "probe.mjs")],
    alias: { ssh2: join(dir, "node_modules", "ssh2") },
    bundle: true,
    platform: "node",
    format: "esm",
    banner: {
      js: `import { createRequire } from 'node:module'; const require = createRequire('file:///worker.mjs');`,
    },
    define: { __dirname: '"/"', __filename: '"/worker.mjs"' },
    outfile: "worker.mjs",
  });
  write(
    "test.capnp",
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (services = [
  (name = "probe", worker = (
    compatibilityDate = "2026-11-01", compatibilityFlags = ["nodejs_compat"],
    globalOutbound = (name = "offline"),
    modules = [(name = "worker.mjs", esModule = embed "worker.mjs")]
  )),
  (name = "offline", network = (deny = ["0.0.0.0/0", "::/0"]))
]);`,
  );
  run(workerd.default, ["test", "test.capnp"], dir);
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
