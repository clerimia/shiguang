import path from "node:path";
import { loadDotEnvInto } from "./config.js";
import { startMachineDaemon } from "./daemon.js";
import { loadMachineConfig, pairMachine, PairingError } from "./pair.js";

declare const __MACHINE_VERSION__: string | undefined;

const MACHINE_VERSION =
  typeof __MACHINE_VERSION__ === "string" && __MACHINE_VERSION__ ? __MACHINE_VERSION__ : "0.1.0";

const USAGE = "Usage: node machine-daemon.mjs [pair [--replace]]";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(USAGE);
    return;
  }
  if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
    console.log(MACHINE_VERSION);
    return;
  }
  if (
    args.length &&
    (args[0] !== "pair" || args.length > 2 || (args.length === 2 && args[1] !== "--replace"))
  ) {
    throw new PairingError(USAGE);
  }

  const envFile = process.env.MACHINE_ENV_FILE ?? path.resolve(process.cwd(), ".env");
  loadDotEnvInto(envFile);
  if (args[0] === "pair") {
    await pairMachine(process.env, { replace: args[1] === "--replace" });
    console.log("[shiguang-machine] Paired. Credentials saved.");
    return;
  }

  const handle = await startMachineDaemon(await loadMachineConfig(process.env));

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shiguang-machine] received ${signal}, shutting down`);
    await handle.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[shiguang-machine] fatal error:", err);
  process.exit(1);
});
