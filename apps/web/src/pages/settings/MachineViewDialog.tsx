import { machineViewInputSchema, type MachineView } from "@shiguang/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { Modal } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { Status } from "./SettingsUi";

const keys = [
  "Backspace",
  "Tab",
  "Enter",
  "Escape",
  "Delete",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
];
const closing = new Map<string, Promise<void>>();

// One view per device. A close handshake can outlive the dialog, including during takeover.
function disconnect(id: string, socket: WebSocket) {
  if (socket.readyState === WebSocket.CLOSED) return;
  const closed = new Promise<void>((resolve) => {
    socket.addEventListener(
      "close",
      () => {
        closing.delete(id);
        resolve();
      },
      { once: true },
    );
  });
  closing.set(id, closed);
  socket.close();
}

type ViewProps = Pick<MachineView, "kind" | "space"> & {
  id: string;
  label: string;
  onClose: () => void;
  onRelease?: () => void;
};

export function MachineViewDialog(props: ViewProps) {
  const [mode, setMode] = useState<MachineView["mode"]>("observe");
  const { label, kind, space, onClose, onRelease } = props;
  if (mode === "control" && !onRelease) setMode("observe");
  const title = kind === "desktop" ? "远程桌面" : space === "2" ? "临时浏览器画面" : "浏览器画面";
  return (
    <Modal open size="lg" title={`${label} · ${title}`} onClose={onClose}>
      <ViewSession key={mode} {...props} mode={mode} onControl={() => setMode("control")} />
    </Modal>
  );
}

function ViewSession({
  id,
  kind,
  space,
  mode,
  onClose,
  onRelease,
  onControl,
}: ViewProps & {
  mode: MachineView["mode"];
  onControl: () => void;
}) {
  const image = useRef<HTMLImageElement>(null);
  const connection = useRef<WebSocket | null>(null);
  const [status, setStatus] = useState<"waiting" | "live" | "closed">("waiting");
  const [text, setText] = useState("");
  const control = mode === "control";

  const send = useCallback(
    (input: unknown) => {
      const socket = connection.current;
      if (!control || socket?.readyState !== WebSocket.OPEN) return false;
      const message = machineViewInputSchema.safeParse(input);
      if (!message.success) return false;
      socket.send(JSON.stringify(message.data));
      return true;
    },
    [control],
  );

  useEffect(() => {
    const target = image.current!;
    let disposed = false;
    let frame: string | undefined;
    const clear = () => {
      connection.current = null;
      target.removeAttribute("src");
      if (frame) URL.revokeObjectURL(frame);
      frame = undefined;
    };
    function stop() {
      const socket = connection.current;
      clear();
      if (socket) disconnect(id, socket);
      if (!disposed) {
        setStatus("closed");
        setText("");
      }
    }
    async function connect() {
      // Always yield once so StrictMode's discarded effect never opens a socket.
      await closing.get(id);
      if (disposed) return;
      const socket = api.machineView(id, { kind, mode, space });
      connection.current = socket;
      socket.onclose = socket.onerror = stop;
      socket.onmessage = ({ data }) => {
        if (disposed || connection.current !== socket || !(data instanceof ArrayBuffer)) return;
        if (data.byteLength < 4 || data.byteLength > 4 * 1024 * 1024) return;
        const bytes = new Uint8Array(data);
        if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
        const previous = frame;
        frame = URL.createObjectURL(new Blob([data], { type: "image/jpeg" }));
        target.src = frame;
        if (previous) URL.revokeObjectURL(previous);
      };
    }
    void connect().catch(stop);
    return () => {
      disposed = true;
      stop();
    };
  }, [id, kind, mode, space]);

  const interactive = control && status === "live";
  useEffect(() => {
    if (!interactive) return;
    const target = image.current!;
    function scroll(event: WheelEvent) {
      event.preventDefault();
      const delta = Math.max(-1000, Math.min(1000, Math.round(event.deltaY)));
      if (delta) send({ type: "scroll", delta });
    }
    target.addEventListener("wheel", scroll, { passive: false });
    return () => target.removeEventListener("wheel", scroll);
  }, [interactive, send]);

  return (
    <div className="min-w-0 space-y-3" data-agent-hidden>
      <div role="status">
        {status === "waiting" ? (
          <Status tone="warning">连接中</Status>
        ) : status === "closed" ? (
          <Status tone="error">画面已断开</Status>
        ) : (
          <Status tone="success">{control ? "已接管" : "观察中"}</Status>
        )}
      </div>
      <img
        ref={image}
        alt={kind === "desktop" ? "远程桌面" : "浏览器画面"}
        draggable={false}
        hidden={status !== "live"}
        className="mx-auto max-h-[34dvh] max-w-full rounded-lg focus-visible:ring-2 focus-visible:ring-ring"
        onLoad={() => {
          if (connection.current) setStatus("live");
        }}
        tabIndex={interactive ? 0 : undefined}
        onClick={
          interactive
            ? (event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                event.currentTarget.focus();
                send({
                  type: "click",
                  x: (event.clientX - rect.left) / rect.width,
                  y: (event.clientY - rect.top) / rect.height,
                });
              }
            : undefined
        }
        onKeyDown={
          interactive
            ? (event) => {
                if (
                  event.ctrlKey ||
                  event.metaKey ||
                  event.altKey ||
                  event.shiftKey ||
                  event.key === "Tab" ||
                  event.key === "Escape" ||
                  !keys.includes(event.key)
                )
                  return;
                event.preventDefault();
                send({ type: "key", key: event.key });
              }
            : undefined
        }
      />
      {interactive && (
        <>
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (send({ type: "text", text })) setText("");
            }}
          >
            <Input
              aria-label="输入文本"
              autoComplete="off"
              spellCheck={false}
              maxLength={512}
              required
              value={text}
              onValueChange={setText}
            />
            <Button type="submit" variant="secondary" disabled={!text || text.length > 512}>
              发送文本
            </Button>
          </form>
          <div className="flex flex-wrap gap-1">
            {keys.map((key) => (
              <Button
                key={key}
                variant="ghost"
                size="xs"
                onClick={() => send({ type: "key", key })}
              >
                {key}
              </Button>
            ))}
          </div>
        </>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>
          关闭画面
        </Button>
        {onRelease &&
          (control ? (
            <Button onClick={onRelease}>交还控制权</Button>
          ) : (
            <Button disabled={status !== "live"} onClick={onControl}>
              接管
            </Button>
          ))}
      </div>
    </div>
  );
}
