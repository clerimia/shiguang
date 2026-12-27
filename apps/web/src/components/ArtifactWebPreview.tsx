import { useEffect, useRef, useState } from "react";
import { cn } from "../lib/utils";

const createNonce = (): string => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replaceAll("-", "");
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
};

const ArtifactWebPreviewFrame = ({
  html,
  title,
  className,
}: {
  html: string;
  title: string;
  className?: string;
}) => {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [nonce] = useState(createNonce);

  useEffect(() => {
    let sent = false;
    const onMessage = (event: MessageEvent) => {
      if (sent) return;
      const target = iframeRef.current?.contentWindow;
      if (!target || event.source !== target) return;
      if (event.origin !== "null" && event.origin !== window.location.origin) return;
      const data = event.data as { type?: unknown; nonce?: unknown } | null;
      if (!data || typeof data !== "object") return;
      if (data.type !== "shiguang:artifact-preview-ready") return;
      if (data.nonce !== nonce) return;
      sent = true;
      window.removeEventListener("message", onMessage);
      // sandbox="allow-scripts" without allow-same-origin gives an opaque "null" origin;
      // targetOrigin "*" matches apps/api/src/http/routes/share.ts and source+nonce are verified above.
      target.postMessage({ type: "shiguang:artifact-preview", nonce, html }, "*");
    };

    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
    };
  }, [nonce, html]);

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-white">
      <iframe
        ref={iframeRef}
        title={title}
        src={`/artifact-preview.html#${nonce}`}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        className={cn("block h-[65vh] min-h-[360px] w-full border-0 bg-white", className)}
      />
    </div>
  );
};

export const ArtifactWebPreview = ({
  cacheKey,
  html,
  title,
  className,
}: {
  cacheKey: string;
  html: string;
  title: string;
  className?: string;
}) => (
  <ArtifactWebPreviewFrame
    key={`${cacheKey}\0${html}`}
    html={html}
    title={title}
    className={className}
  />
);
