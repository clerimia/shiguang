import type { MachineView } from "@shiguang/shared";
import { useEffect, useRef, useState } from "react";
import { Modal } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Status } from "@/components/ui/status";
import {
  CONTROL_KEYS,
  isForwardableKeyEvent,
  MAX_TEXT_INPUT_LENGTH,
  normalizeClickCoords,
  resolveEffectiveViewMode,
  useMachineViewSession,
} from "@/lib/machine-view-session";

type ViewProps = Pick<MachineView, "kind" | "space"> & {
  id: string;
  label: string;
  onClose: () => void;
  onRelease?: () => void;
};

export function MachineViewDialog(props: ViewProps) {
  const [mode, setMode] = useState<MachineView["mode"]>("observe");
  const { label, kind, space, onClose, onRelease } = props;
  const effectiveMode = resolveEffectiveViewMode(mode, Boolean(onRelease));

  useEffect(() => {
    if (mode !== effectiveMode) setMode(effectiveMode);
  }, [mode, effectiveMode]);

  const title = kind === "desktop" ? "远程桌面" : space === "2" ? "临时浏览器画面" : "浏览器画面";
  return (
    <Modal open size="lg" title={`${label} · ${title}`} onClose={onClose}>
      <MachineViewSessionPanel
        key={effectiveMode}
        {...props}
        mode={effectiveMode}
        onControl={() => setMode("control")}
      />
    </Modal>
  );
}

export function MachineViewSessionPanel({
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
  const { status, control, interactive, text, setText, send, sendText, markLive } =
    useMachineViewSession({
      id,
      kind,
      space,
      mode,
      imageRef: image,
    });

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
        onLoad={markLive}
        tabIndex={interactive ? 0 : undefined}
        onClick={
          interactive
            ? (event) => {
                const coords = normalizeClickCoords(
                  event.clientX,
                  event.clientY,
                  event.currentTarget.getBoundingClientRect(),
                );
                event.currentTarget.focus();
                if (coords) send({ type: "click", ...coords });
              }
            : undefined
        }
        onKeyDown={
          interactive
            ? (event) => {
                if (!isForwardableKeyEvent(event)) return;
                event.preventDefault();
                send({ type: "key", key: event.key });
              }
            : undefined
        }
      />
      {interactive && (
        <>
          <form
            className="flex min-w-0 items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              sendText();
            }}
          >
            <Input
              aria-label="输入文本"
              autoComplete="off"
              spellCheck={false}
              maxLength={MAX_TEXT_INPUT_LENGTH}
              required
              className="min-w-0 flex-1"
              value={text}
              onValueChange={setText}
            />
            <Button
              type="submit"
              variant="secondary"
              disabled={!text || text.length > MAX_TEXT_INPUT_LENGTH}
            >
              发送文本
            </Button>
          </form>
          <div className="flex flex-wrap gap-1">
            {CONTROL_KEYS.map((key) => (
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
