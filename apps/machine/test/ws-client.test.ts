import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { Duplex } from "node:stream";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { startMachineDaemon, type MachineDaemonHandle } from "../src/daemon.js";
import {
  MACHINE_PROTOCOL_VERSION,
  type MachineHeartbeat,
  type MachineHello,
  type MachineRpcErrorResponse,
  type MachineRpcSuccessResponse,
} from "../src/protocol.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

type InboundFrame =
  MachineHello | MachineHeartbeat | MachineRpcSuccessResponse | MachineRpcErrorResponse;

function encodeTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function decodeFrames(chunk: Buffer): string[] {
  const messages: string[] = [];
  let offset = 0;
  while (offset + 2 <= chunk.length) {
    const opcode = chunk[offset]! & 0x0f;
    const masked = (chunk[offset + 1]! & 0x80) !== 0;
    let len = chunk[offset + 1]! & 0x7f;
    offset += 2;
    if (len === 126) {
      if (offset + 2 > chunk.length) break;
      len = chunk.readUInt16BE(offset);
      offset += 2;
    } else if (len === 127) {
      if (offset + 8 > chunk.length) break;
      len = Number(chunk.readBigUInt64BE(offset));
      offset += 8;
    }
    const maskBytes = masked ? chunk.subarray(offset, offset + 4) : null;
    if (masked) offset += 4;
    if (offset + len > chunk.length) break;
    const data = Buffer.from(chunk.subarray(offset, offset + len));
    offset += len;
    if (maskBytes) {
      for (let i = 0; i < data.length; i++) {
        data[i] = data[i]! ^ maskBytes[i % 4]!;
      }
    }
    if (opcode === 0x01) {
      messages.push(data.toString("utf8"));
    }
  }
  return messages;
}

describe("MachineDaemon + WebSocket RPC v1 roundtrip", () => {
  let tmpDir: string | null = null;
  let daemon: MachineDaemonHandle | null = null;
  let server: http.Server | null = null;
  let activeSocket: Duplex | null = null;

  afterEach(async () => {
    if (daemon) {
      await daemon.stop();
      daemon = null;
    }
    if (activeSocket) {
      activeSocket.destroy();
      activeSocket = null;
    }
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  it("sends hello + heartbeat with auth headers, handles heartbeat_ack, and executes RPC roundtrips", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "shiguang-ws-test-"));
    const workspace = path.join(tmpDir, "workspace");

    let capturedAuthHeader: string | undefined;
    let capturedMachineId: string | undefined;
    let capturedSig: string | undefined;
    let clientSocket: Duplex | null = null;
    const receivedMessages: InboundFrame[] = [];
    const waiters: Array<() => void> = [];

    const waitForMessage = async <T extends InboundFrame>(
      predicate: (m: InboundFrame) => m is T,
    ): Promise<T> => {
      const existing = receivedMessages.find(predicate);
      if (existing) return existing;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for WS message")),
          5_000,
        );
        const check = () => {
          const found = receivedMessages.find(predicate);
          if (found) {
            clearTimeout(timer);
            resolve(found);
          }
        };
        waiters.push(check);
      });
    };

    server = http.createServer();
    server.on("upgrade", (req, socket) => {
      capturedAuthHeader = req.headers.authorization;
      capturedMachineId = req.headers["x-machine-id"] as string | undefined;
      capturedSig = req.headers["x-machine-signature"] as string | undefined;
      const key = req.headers["sec-websocket-key"];
      const accept = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      clientSocket = socket;
      activeSocket = socket;
      socket.on("data", (chunk: Buffer) => {
        for (const text of decodeFrames(chunk)) {
          try {
            const parsed = JSON.parse(text) as InboundFrame;
            receivedMessages.push(parsed);
            for (const w of waiters) w();
          } catch {
            // ignore non-json
          }
        }
      });
    });

    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");

    const freePortServer = http.createServer();
    await new Promise<void>((resolve) => freePortServer.listen(0, "127.0.0.1", resolve));
    const freeAddr = freePortServer.address();
    const healthPort = typeof freeAddr === "object" && freeAddr ? freeAddr.port : 18799;
    await new Promise<void>((resolve) => freePortServer.close(() => resolve()));

    const config = loadConfig({
      MACHINE_ID: "test-vps",
      MACHINE_NAME: "Test VPS",
      MACHINE_WS_URL: `ws://127.0.0.1:${addr.port}/api/machine/ws`,
      MACHINE_TOKEN: "super-secret-machine-token",
      MACHINE_WORKSPACE: workspace,
      MACHINE_HEALTH_HOST: "127.0.0.1",
      MACHINE_HEALTH_PORT: String(healthPort),
      MACHINE_HEARTBEAT_MS: "60000",
    });

    daemon = await startMachineDaemon(config);

    // 1. Verify hello handshake arrives first with exact v1 protocol fields
    const hello = await waitForMessage((m): m is MachineHello => m.type === "hello");
    expect(hello.protocolVersion).toBe(MACHINE_PROTOCOL_VERSION);
    expect(hello.nodeId).toBe("test-vps");
    expect(hello.capabilities).toEqual([
      "list",
      "read",
      "write",
      "exec",
      "stat",
      "read_artifact_bytes",
    ]);

    // 2. Verify heartbeat arrives with numeric timestamp + auth headers
    const hb = await waitForMessage((m): m is MachineHeartbeat => m.type === "heartbeat");
    expect(hb.timestamp).toBeTypeOf("number");
    expect(hb.nodeVersion).toBe(process.version);
    expect(capturedAuthHeader).toBe("Bearer super-secret-machine-token");
    expect(capturedMachineId).toBe("test-vps");
    expect(capturedSig).toMatch(/^[a-f0-9]{64}$/);

    // 3. Send heartbeat_ack and verify /health reports connected + lastHeartbeatAckAt
    clientSocket!.write(
      encodeTextFrame(JSON.stringify({ type: "heartbeat_ack", timestamp: Date.now() })),
    );
    await new Promise((r) => setTimeout(r, 30));

    const healthResp = await fetch(`http://127.0.0.1:${healthPort}/health`);
    expect(healthResp.status).toBe(200);
    const healthJson = (await healthResp.json()) as {
      ok: boolean;
      ws: { state: string; lastHeartbeatAckAt: string | null };
    };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.ws.state).toBe("connected");
    expect(healthJson.ws.lastHeartbeatAckAt).toBeTypeOf("string");

    // 4. RPC write -> read -> traversal error (all carrying `method`)
    clientSocket!.write(
      encodeTextFrame(
        JSON.stringify({
          type: "rpc_request",
          id: "req-write-1",
          method: "write",
          params: { path: "demo.txt", content: "hello from brain" },
        }),
      ),
    );
    const writeResp = await waitForMessage(
      (m): m is MachineRpcSuccessResponse =>
        m.type === "rpc_response" && m.id === "req-write-1" && m.ok === true,
    );
    expect(writeResp.method).toBe("write");
    expect((writeResp.result as { bytesWritten: number }).bytesWritten).toBe(16);

    clientSocket!.write(
      encodeTextFrame(
        JSON.stringify({
          type: "rpc_request",
          id: "req-read-1",
          method: "read",
          params: { path: "demo.txt" },
        }),
      ),
    );
    const readResp = await waitForMessage(
      (m): m is MachineRpcSuccessResponse =>
        m.type === "rpc_response" && m.id === "req-read-1" && m.ok === true,
    );
    expect(readResp.method).toBe("read");
    expect((readResp.result as { content: string }).content).toBe("hello from brain");

    clientSocket!.write(
      encodeTextFrame(
        JSON.stringify({
          type: "rpc_request",
          id: "req-escape-1",
          method: "read",
          params: { path: "../outside.txt" },
        }),
      ),
    );
    const escapeResp = await waitForMessage(
      (m): m is MachineRpcErrorResponse =>
        m.type === "rpc_response" && m.id === "req-escape-1" && m.ok === false,
    );
    expect(escapeResp.method).toBe("read");
    expect(escapeResp.error.code).toBe("PATH_OUTSIDE_WORKSPACE");
  });
});
