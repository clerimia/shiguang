import { Mic, Square, Trash2, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui";
import { formatDurationMs } from "@/lib/stream-helpers";

interface RecordedAudio {
  file: File;
  previewUrl: string;
  durationMs: number;
}

const pickMimeType = (): string => {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "audio/webm";
  }
  for (const candidate of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"]) {
    if (MediaRecorder.isTypeSupported(candidate)) return candidate;
  }
  return "audio/webm";
};

const mimeToExt = (mime: string): string => {
  if (mime.includes("mp4")) return "m4a";
  if (mime.includes("ogg")) return "ogg";
  if (mime.includes("mpeg")) return "mp3";
  if (mime.includes("wav")) return "wav";
  return "webm";
};

export function VoiceRecorder({
  uploading,
  onUpload,
  onCancel,
}: {
  uploading: boolean;
  onUpload: (file: File, durationMs: number) => Promise<void>;
  onCancel: () => void;
}) {
  const [recording, setRecording] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [recorded, setRecorded] = useState<RecordedAudio | null>(null);
  const [error, setError] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startedAtRef = useRef<number>(0);
  const timerRef = useRef<number | null>(null);

  const stopTracks = () => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  };

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
      if (recorderRef.current && recorderRef.current.state !== "inactive") {
        recorderRef.current.stop();
      }
      stopTracks();
      if (recorded?.previewUrl) URL.revokeObjectURL(recorded.previewUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const startRecording = async () => {
    setError(null);
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function" ||
      typeof MediaRecorder === "undefined"
    ) {
      setError("当前浏览器不支持录音");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mimeType = pickMimeType();
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recorderRef.current = recorder;
      chunksRef.current = [];
      startedAtRef.current = Date.now();
      setElapsedMs(0);

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        if (timerRef.current) {
          window.clearInterval(timerRef.current);
          timerRef.current = null;
        }
        stopTracks();
        const durationMs = Math.max(500, Date.now() - startedAtRef.current);
        const rawMime = recorder.mimeType || mimeType || "audio/webm";
        const cleanMime = rawMime.split(";")[0]?.trim() || "audio/webm";
        const blob = new Blob(chunksRef.current, { type: cleanMime });
        const ext = mimeToExt(cleanMime);
        const file = new File([blob], `voice-${Date.now()}.${ext}`, { type: cleanMime });
        const previewUrl = URL.createObjectURL(blob);
        setRecorded({ file, previewUrl, durationMs });
        setRecording(false);
      };

      recorder.start();
      setRecording(true);
      timerRef.current = window.setInterval(() => {
        setElapsedMs(Date.now() - startedAtRef.current);
      }, 250);
    } catch {
      stopTracks();
      setError("无法访问麦克风，请检查浏览器权限");
    }
  };

  const stopRecording = () => {
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      recorderRef.current.stop();
    }
  };

  const reset = () => {
    if (recorded?.previewUrl) URL.revokeObjectURL(recorded.previewUrl);
    setRecorded(null);
    setElapsedMs(0);
    setError(null);
  };

  return (
    <div className="space-y-2.5 rounded-2xl bg-white p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs text-heading">
          <span
            className={
              recording
                ? "size-2 animate-pulse rounded-full bg-destructive"
                : "size-2 rounded-full bg-warm"
            }
          />
          <span className="font-medium">
            {recording ? "正在录音" : recorded ? "语音预览" : "录制语音"}
          </span>
          {(recording || recorded) && (
            <span className="text-muted-foreground tabular-nums">
              {formatDurationMs(recording ? elapsedMs : recorded?.durationMs)}
            </span>
          )}
        </div>
        <Button variant="ghost" size="xs" onClick={onCancel} disabled={uploading}>
          收起
        </Button>
      </div>

      {error && <p className="text-xs text-destructive">{error}</p>}

      {recorded ? (
        <div className="space-y-2">
          <audio controls src={recorded.previewUrl} className="h-9 w-full" />
          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" size="xs" onClick={reset} disabled={uploading}>
              <Trash2 size={12} /> 重录
            </Button>
            <Button
              variant="brand"
              size="xs"
              disabled={uploading}
              onClick={() => void onUpload(recorded.file, recorded.durationMs)}
            >
              {uploading ? <Spinner className="size-3" /> : <Upload size={12} />} 添加语音
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
            {recording ? "点击停止结束录制" : "最长支持 20 MB"}
          </span>
          {recording ? (
            <Button variant="destructive" size="sm" onClick={stopRecording}>
              <Square size={12} /> 停止
            </Button>
          ) : (
            <Button variant="default" size="sm" onClick={() => void startRecording()}>
              <Mic size={13} /> 开始录音
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
