import { settingsApi } from "@/features/settings";
import type { ModelConfigUpdate, ModelProvider } from "@shiguang/shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useToast } from "@/components/toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

import { queryKeys } from "@/lib/query-keys";
import { AvatarMark } from "./WelcomeChrome";
import { isVerifiedRealModel } from "../welcome-draft";

export function ModelStep({
  onConnected,
  onContinue,
}: {
  onConnected: () => void;
  onContinue: () => void;
}) {
  const { toast } = useToast();
  // 沿用上一屏检查结果缓存，不在挂载时重复主动请求模型配置接口。
  const query = useQuery({
    queryKey: queryKeys.settingsModel,
    queryFn: settingsApi.modelConfig,
    retry: false,
    enabled: false,
  });
  const config = query.data;
  const [provider, setProvider] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [key, setKey] = useState("");
  useEffect(() => {
    if (!config) return;
    setProvider(config.provider === "mock" ? "" : config.provider);
    setBaseUrl(config.base_url);
    setModel(config.model);
  }, [config]);
  const test = useMutation({
    mutationFn: async () => {
      const draft: ModelConfigUpdate = {
        provider: provider ? (provider as ModelProvider) : undefined,
        base_url: baseUrl || undefined,
        model,
        ...(key ? { api_key: key } : {}),
      };
      const result = await settingsApi.testModel(draft);
      if (result.ok && (key || provider || model)) await settingsApi.updateModelConfig(draft);
      return result;
    },
    onSuccess: (result) => {
      if (result.ok) onConnected();
      else toast(result.error ?? "连接失败", "error");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "连接失败", "error"),
  });
  if (isVerifiedRealModel(config) && !query.isError) {
    return (
      <div className="space-y-6">
        <AvatarMark avatar={{ kind: "preset", id: "11" }} size="small" />
        <h1 className="text-3xl font-normal text-heading">连接模型</h1>
        <p role="status" className="text-sm text-success">
          ● 连接正常
        </p>
        <Button variant="secondary" onClick={() => onConnected()}>
          继续
        </Button>
      </div>
    );
  }
  return (
    <div className="space-y-5">
      <AvatarMark avatar={{ kind: "preset", id: "11" }} size="small" />
      <h1 className="text-3xl font-normal text-heading">连接模型</h1>
      <div className="space-y-3">
        <label className="block text-sm text-muted-foreground">
          服务商
          <Input
            aria-label="服务商"
            value={provider}
            onValueChange={setProvider}
            placeholder="openai"
          />
        </label>
        <label className="block text-sm text-muted-foreground">
          API Key
          <Input
            aria-label="API Key"
            type="password"
            autoComplete="off"
            value={key}
            onValueChange={setKey}
          />
        </label>
        <label className="block text-sm text-muted-foreground">
          端点
          <Input
            aria-label="模型端点"
            value={baseUrl}
            onValueChange={setBaseUrl}
            placeholder="https://api.openai.com/v1"
          />
        </label>
        <label className="block text-sm text-muted-foreground">
          模型
          <Input aria-label="模型" value={model} onValueChange={setModel} placeholder="模型名称" />
        </label>
      </div>
      {query.error && (
        <p role="alert" className="text-sm text-destructive">
          无法读取模型设置
        </p>
      )}
      <div className="flex gap-2">
        <Button variant="brand" disabled={test.isPending} onClick={() => test.mutate()}>
          {test.isPending ? "测试中" : "测试并连接"}
        </Button>
        <Button variant="secondary" onClick={() => onContinue()}>
          稍后设置
        </Button>
      </div>
    </div>
  );
}
