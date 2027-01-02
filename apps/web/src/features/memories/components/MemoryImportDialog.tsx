import { queryKeys } from "@/lib/query-keys";
import { memoriesApi } from "@/features/memories/api";
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FileInput, FileInputDropzone, FileInputTrigger } from "@ui-sdk/react/file-input";
import { FileUp } from "lucide-react";
import { MEMORY_IMPORT_TYPES, memoryImportFileSchema, type MemoryFolder } from "@shiguang/shared";

import { useToast } from "@/components/toast";
import { Modal } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { RadioGroup, Radio } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";

const accept = Object.keys(MEMORY_IMPORT_TYPES)
  .map((extension) => "." + extension)
  .join(",");

export const MemoryImportDialog = ({
  folders,
  onClose,
  onImported,
}: {
  folders: MemoryFolder[];
  onClose: () => void;
  onImported: (folder: string) => void;
}) => {
  const [file, setFile] = useState<File>();
  const [folder, setFolder] = useState("");
  const [organize, setOrganize] = useState(true);
  const [error, setError] = useState("");
  const client = useQueryClient();
  const { toast } = useToast();
  const upload = useMutation({
    mutationFn: (selected: File) =>
      memoriesApi.importMemory(selected, { folder: folder || undefined, organize }),
    onSuccess: async (result) => {
      await Promise.all(
        [queryKeys.memories, queryKeys.tasks, queryKeys.chat].map((queryKey) =>
          client.invalidateQueries({ queryKey }),
        ),
      );
      if (result.warning) toast(result.warning);
      onClose();
      onImported(result.folder);
    },
    onError: (reason) => setError(reason.message),
  });
  const select = (selected?: File) => {
    const parsed = memoryImportFileSchema.safeParse(selected);
    setError(parsed.success ? "" : (parsed.error.issues[0]?.message ?? "文件不可用"));
    setFile(parsed.success ? selected : undefined);
  };
  return (
    <Modal
      open
      size="sm"
      title="导入文件"
      onClose={() => !upload.isPending && onClose()}
      footer={
        <Button
          variant="brand"
          disabled={!file || upload.isPending}
          onClick={() => file && upload.mutate(file)}
        >
          {upload.isPending ? "导入中…" : "导入"}
        </Button>
      }
    >
      <div className="grid min-w-0 gap-5">
        <FileInput
          aria-label="导入文件"
          accept={accept}
          disabled={upload.isPending}
          value={file ? [file] : []}
          onValueChange={(files) => select(files[0])}
          onReject={(items) => select(items[0]?.file)}
        >
          <FileInputDropzone className="flex min-w-0 flex-col items-center gap-2 rounded-2xl border border-dashed border-border-strong p-5 text-sm data-[dragging]:bg-brand-soft">
            <FileUp size={24} className="text-muted-foreground" />
            <FileInputTrigger className="max-w-full cursor-pointer truncate font-medium text-heading hover:text-brand">
              {file ? file.name : "选择或拖入文件"}
            </FileInputTrigger>
            <span className="text-xs text-muted-foreground">MD、TXT、PDF、DOCX、图片 · 10 MB</span>
          </FileInputDropzone>
        </FileInput>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <RadioGroup
          aria-label="目标文件夹"
          value={folder || "/"}
          disabled={upload.isPending}
          onValueChange={(value) => setFolder(value && value !== "/" ? value : "")}
        >
          <Radio value="/">由助手自动归类</Radio>
          {folders.map(({ name }) => (
            <Radio key={name} value={name} className="max-w-full">
              <span className="truncate">{name}</span>
            </Radio>
          ))}
        </RadioGroup>
        <div className="flex items-center justify-between text-sm">
          导入后整理
          <Switch
            aria-label="导入后整理"
            checked={organize}
            disabled={upload.isPending}
            onCheckedChange={setOrganize}
          />
        </div>
      </div>
    </Modal>
  );
};
