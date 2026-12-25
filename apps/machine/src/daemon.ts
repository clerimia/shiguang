import type { MachineConfig } from "./config.js";
import { runControlledExec } from "./exec.js";
import { startHealthServer, type HealthServerHandle } from "./health-server.js";
import { JailError, WorkspaceJail } from "./jail.js";
import type {
  MachineExecParams,
  MachineListParams,
  MachineMethod,
  MachineReadArtifactBytesParams,
  MachineReadParams,
  MachineStatParams,
  MachineWriteParams,
} from "./protocol.js";
import { MachineWsClient } from "./ws-client.js";

export interface MachineDaemonHandle {
  config: MachineConfig;
  jail: WorkspaceJail;
  wsClient: MachineWsClient;
  healthServer: HealthServerHandle;
  stop: () => Promise<void>;
}

export async function dispatchMachineMethod(
  method: MachineMethod,
  params: Record<string, unknown>,
  jail: WorkspaceJail,
  config: MachineConfig,
): Promise<unknown> {
  switch (method) {
    case "list":
      return jail.list(params as unknown as MachineListParams);
    case "stat":
      if (typeof params.path !== "string") {
        throw new JailError("BAD_REQUEST", "stat requires a string path");
      }
      return jail.stat(params as unknown as MachineStatParams);
    case "read":
      if (typeof params.path !== "string") {
        throw new JailError("BAD_REQUEST", "read requires a string path");
      }
      return jail.read(params as unknown as MachineReadParams);
    case "write":
      if (typeof params.path !== "string" || typeof params.content !== "string") {
        throw new JailError("BAD_REQUEST", "write requires string path and content");
      }
      return jail.write(params as unknown as MachineWriteParams);
    case "read_artifact_bytes":
      if (typeof params.path !== "string") {
        throw new JailError("BAD_REQUEST", "read_artifact_bytes requires a string path");
      }
      return jail.readArtifactBytes(params as unknown as MachineReadArtifactBytesParams);
    case "exec":
      if (typeof params.command !== "string") {
        throw new JailError("BAD_REQUEST", "exec requires a string command");
      }
      return runControlledExec(params as unknown as MachineExecParams, {
        jail,
        defaultTimeoutMs: config.execDefaultTimeoutMs,
        maxTimeoutMs: config.execMaxTimeoutMs,
        maxOutputBytes: config.maxOutputBytes,
        allowedEnvKeys: config.allowedEnvKeys,
      });
    default:
      throw new JailError("BAD_REQUEST", `Unsupported RPC method: ${String(method)}`);
  }
}

export async function startMachineDaemon(config: MachineConfig): Promise<MachineDaemonHandle> {
  const startedAtMs = Date.now();
  const jail = new WorkspaceJail({
    root: config.workspace,
    maxReadBytes: config.maxReadBytes,
    maxArtifactBytes: config.maxArtifactBytes,
  });
  const resolvedRoot = await jail.init();
  const effectiveConfig: MachineConfig = {
    ...config,
    workspace: resolvedRoot,
  };

  const wsClient = new MachineWsClient({
    config: effectiveConfig,
    startedAtMs,
    onRpc: (method, params) => dispatchMachineMethod(method, params, jail, effectiveConfig),
  });

  const healthServer = await startHealthServer(effectiveConfig, startedAtMs, () =>
    wsClient.getStatus(),
  );
  wsClient.start();

  console.log(
    `[shiguang-machine] started id=${effectiveConfig.machineId} workspace=${effectiveConfig.workspace} health=http://${healthServer.host}:${healthServer.port}/health`,
  );

  return {
    config: effectiveConfig,
    jail,
    wsClient,
    healthServer,
    stop: async () => {
      wsClient.stop();
      await healthServer.close();
    },
  };
}
