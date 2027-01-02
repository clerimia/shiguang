import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";

const bindings = env as unknown as Env;

interface AlarmTestableHub {
  ready: Promise<void>;
  runMomentMediaGc: () => Promise<unknown>;
  runArtifactMediaGc: () => Promise<unknown>;
  isFenceActive: (fence: unknown) => Promise<boolean>;
  evaluateSystemAlerts: () => Promise<unknown>;
  diagnosticEvents: Array<{
    event: string;
    error_category: string;
    summary: string;
  }>;
  alarm: () => Promise<void>;
}

const makeSecretPayloads = (sentinel: string): Array<{ label: string; value: unknown }> => [
  { label: "Error.message", value: new Error(`R2 delete failed: ${sentinel}`) },
  { label: "string", value: `raw gc failure: ${sentinel}` },
  { label: "object.reason", value: { reason: `gc reason leak: ${sentinel}` } },
  {
    label: "Error.code",
    value: Object.assign(new Error("boom"), { code: `ERR_${sentinel}` }),
  },
];

beforeEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe("#97 GC failure log redaction", () => {
  it("redacts outer Moment and Artifact GC rejections, logs fixed events, and continues alarm execution", async () => {
    const sentinel = "GC_LEAK_SENTINEL_97";
    for (const payload of makeSecretPayloads(sentinel)) {
      const warnCalls: unknown[][] = [];
      const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args) => {
        warnCalls.push(args);
      });

      await runInDurableObject(getHub(bindings), async (instance) => {
        const hub = instance as unknown as AlarmTestableHub;
        await hub.ready;
        hub.diagnosticEvents.length = 0;

        const momentSpy = vi.spyOn(hub, "runMomentMediaGc").mockRejectedValueOnce(payload.value);
        const artifactSpy = vi
          .spyOn(hub, "runArtifactMediaGc")
          .mockRejectedValueOnce(payload.value);
        const alertsSpy = vi.spyOn(hub, "evaluateSystemAlerts").mockResolvedValueOnce(undefined);
        try {
          await hub.alarm();

          expect(momentSpy, payload.label).toHaveBeenCalledTimes(1);
          expect(artifactSpy, payload.label).toHaveBeenCalledTimes(1);
          expect(alertsSpy, payload.label).toHaveBeenCalledTimes(1);
        } finally {
          momentSpy.mockRestore();
          artifactSpy.mockRestore();
          alertsSpy.mockRestore();
        }

        const momentDiag = hub.diagnosticEvents.find((e) => e.event === "moment_media_gc.failed");
        const artifactDiag = hub.diagnosticEvents.find(
          (e) => e.event === "artifact_media_gc.failed",
        );
        expect(momentDiag, payload.label).toBeDefined();
        expect(artifactDiag, payload.label).toBeDefined();
        expect(momentDiag?.error_category, payload.label).toBe("storage_r2");
        expect(artifactDiag?.error_category, payload.label).toBe("storage_r2");
        expect(momentDiag?.summary, payload.label).toBe("moment media GC failed");
        expect(artifactDiag?.summary, payload.label).toBe("artifact media GC failed");
        expect(JSON.stringify(hub.diagnosticEvents), payload.label).not.toContain(sentinel);
      });

      warnSpy.mockRestore();
      const joined = warnCalls.map((args) => args.map((v) => String(v)).join(" ")).join("\n");
      expect(joined, payload.label).not.toContain(sentinel);
      expect(joined, payload.label).toContain("moment_media_gc.failed");
      expect(joined, payload.label).toContain("artifact_media_gc.failed");
      expect(joined, payload.label).toContain("moment media GC failed");
      expect(joined, payload.label).toContain("artifact media GC failed");
      expect(joined, payload.label).not.toContain("[shiguang] moment media GC failed");
      expect(joined, payload.label).not.toContain("[shiguang] artifact media GC failed");
    }
  });

  it("stops before Artifact GC when fence becomes inactive after Moment GC failure", async () => {
    const sentinel = "GC_FENCE_SENTINEL_97";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await runInDurableObject(getHub(bindings), async (instance) => {
        const hub = instance as unknown as AlarmTestableHub;
        await hub.ready;
        hub.diagnosticEvents.length = 0;

        let momentFailed = false;
        const origFence = hub.isFenceActive.bind(instance);
        const fenceSpy = vi.spyOn(hub, "isFenceActive").mockImplementation(async (fence) => {
          if (momentFailed) return false;
          return origFence(fence);
        });
        const momentSpy = vi.spyOn(hub, "runMomentMediaGc").mockImplementation(async () => {
          momentFailed = true;
          throw new Error(`moment gc failed: ${sentinel}`);
        });
        const artifactSpy = vi.spyOn(hub, "runArtifactMediaGc").mockResolvedValue(undefined);

        await hub.alarm();

        expect(momentSpy).toHaveBeenCalledTimes(1);
        expect(fenceSpy).toHaveBeenCalled();
        expect(artifactSpy).not.toHaveBeenCalled();
        expect(hub.diagnosticEvents.some((e) => e.event === "moment_media_gc.failed")).toBe(true);
        expect(JSON.stringify(hub.diagnosticEvents)).not.toContain(sentinel);
      });
    } finally {
      warnSpy.mockRestore();
    }
  });
});
