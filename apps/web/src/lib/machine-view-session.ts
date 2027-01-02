import { machinesApi } from "@/features/machines";
import { machineViewInputSchema, type MachineView } from "@shiguang/shared";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

export const CONTROL_KEYS = [
  "Backspace",
  "Tab",
  "Enter",
  "Escape",
  "Delete",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
] as const;

export const MIN_JPEG_BYTES = 4;
export const MAX_JPEG_BYTES = 4 * 1024 * 1024;
export const MAX_SCROLL_DELTA = 1000;
export const MAX_TEXT_INPUT_LENGTH = 512;

export type MachineViewStatus = "waiting" | "live" | "closed";

export interface MachineViewClosingRegistry {
  wait(id: string): Promise<void>;
  disconnect(id: string, socket: WebSocket): void;
}

// One view per device. A close handshake can outlive the dialog, including during takeover.
export function createMachineViewClosingRegistry(): MachineViewClosingRegistry {
  const pending = new Map<string, Promise<void>>();
  return {
    async wait(id: string) {
      await pending.get(id);
    },
    disconnect(id: string, socket: WebSocket) {
      if (socket.readyState === WebSocket.CLOSED) return;
      const closed = new Promise<void>((resolve) => {
        socket.addEventListener(
          "close",
          () => {
            pending.delete(id);
            resolve();
          },
          { once: true },
        );
      });
      pending.set(id, closed);
      socket.close();
    },
  };
}

const defaultClosingRegistry = createMachineViewClosingRegistry();

export function isValidJpegFrame(data: unknown): data is ArrayBuffer {
  if (!(data instanceof ArrayBuffer)) return false;
  if (data.byteLength < MIN_JPEG_BYTES || data.byteLength > MAX_JPEG_BYTES) return false;
  const bytes = new Uint8Array(data);
  return bytes[0] === 0xff && bytes[1] === 0xd8;
}

export function clampScrollDelta(deltaY: number): number {
  return Math.max(-MAX_SCROLL_DELTA, Math.min(MAX_SCROLL_DELTA, Math.round(deltaY)));
}

export function normalizeClickCoords(
  clientX: number,
  clientY: number,
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
): { x: number; y: number } | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  return {
    x: (clientX - rect.left) / rect.width,
    y: (clientY - rect.top) / rect.height,
  };
}

export function isForwardableKeyEvent(event: {
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  key: string;
}): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  if (event.key === "Tab" || event.key === "Escape") return false;
  return (CONTROL_KEYS as readonly string[]).includes(event.key);
}

export function parseViewInput(input: unknown) {
  const result = machineViewInputSchema.safeParse(input);
  return result.success ? result.data : null;
}

export function resolveEffectiveViewMode(
  requestedMode: MachineView["mode"],
  canRelease: boolean,
): MachineView["mode"] {
  return requestedMode === "control" && !canRelease ? "observe" : requestedMode;
}

export function resolveActiveView(
  requestedView: MachineView["kind"] | null,
  capabilities: { browserView: boolean; desktopView: boolean },
): MachineView["kind"] | null {
  if (!requestedView) return null;
  return requestedView === "browser"
    ? capabilities.browserView
      ? "browser"
      : null
    : capabilities.desktopView
      ? "desktop"
      : null;
}

export interface UseMachineViewSessionOptions {
  id: string;
  kind: MachineView["kind"];
  space: MachineView["space"];
  mode: MachineView["mode"];
  imageRef: RefObject<HTMLImageElement | null>;
  registry?: MachineViewClosingRegistry;
  openSocket?: (id: string, params: MachineView) => WebSocket;
}

export function useMachineViewSession({
  id,
  kind,
  space,
  mode,
  imageRef,
  registry = defaultClosingRegistry,
  openSocket = machinesApi.machineView,
}: UseMachineViewSessionOptions) {
  const connection = useRef<WebSocket | null>(null);
  const [status, setStatus] = useState<MachineViewStatus>("waiting");
  const [text, setText] = useState("");
  const control = mode === "control";
  const interactive = control && status === "live";

  const send = useCallback(
    (input: unknown): boolean => {
      const socket = connection.current;
      if (!control || socket?.readyState !== WebSocket.OPEN) return false;
      const message = parseViewInput(input);
      if (!message) return false;
      socket.send(JSON.stringify(message));
      return true;
    },
    [control],
  );

  const markLive = useCallback(() => {
    if (connection.current) setStatus("live");
  }, []);

  useEffect(() => {
    const target = imageRef.current;
    if (!target) return;
    let disposed = false;
    let frameUrl: string | undefined;

    const clearFrame = () => {
      connection.current = null;
      target.removeAttribute("src");
      if (frameUrl) URL.revokeObjectURL(frameUrl);
      frameUrl = undefined;
    };

    const stop = () => {
      const socket = connection.current;
      clearFrame();
      if (socket) registry.disconnect(id, socket);
      if (!disposed) {
        setStatus("closed");
        setText("");
      }
    };

    const connect = async () => {
      // Always yield once so StrictMode's discarded effect never opens a socket.
      await registry.wait(id);
      if (disposed) return;
      const socket = openSocket(id, { kind, mode, space });
      connection.current = socket;
      socket.onclose = socket.onerror = stop;
      socket.onmessage = ({ data }) => {
        if (disposed || connection.current !== socket || !isValidJpegFrame(data)) return;
        const previous = frameUrl;
        frameUrl = URL.createObjectURL(new Blob([data], { type: "image/jpeg" }));
        target.src = frameUrl;
        if (previous) URL.revokeObjectURL(previous);
      };
    };

    void connect().catch(stop);
    return () => {
      disposed = true;
      stop();
    };
  }, [id, kind, mode, space, imageRef, registry, openSocket]);

  useEffect(() => {
    if (!interactive) return;
    const target = imageRef.current;
    if (!target) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const delta = clampScrollDelta(event.deltaY);
      if (delta) send({ type: "scroll", delta });
    };
    target.addEventListener("wheel", onWheel, { passive: false });
    return () => target.removeEventListener("wheel", onWheel);
  }, [interactive, imageRef, send]);

  const sendText = useCallback(() => {
    if (send({ type: "text", text })) {
      setText("");
      return true;
    }
    return false;
  }, [send, text]);

  return {
    status,
    control,
    interactive,
    text,
    setText,
    send,
    sendText,
    markLive,
  };
}
