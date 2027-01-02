import { settingsApi } from "@/features/settings";
import { authApi } from "@/features/auth";
import { onboardingApi } from "@/features/onboarding/api";
import { memoriesApi } from "@/features/memories";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useShortcut } from "@ui-sdk/react/shortcuts";
import { ChevronRight, Sun } from "lucide-react";
import { useEffect, useState } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { MemoryImportDialog } from "@/features/memories";
import { useToast } from "@/components/toast";
import { ConfirmDialog } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { AvatarStep } from "./components/AvatarStep";
import { BotNameStep, OwnerNameStep, StartStep } from "./components/IdentitySteps";
import { InterestsStep } from "./components/InterestsStep";
import { MachineStep } from "./components/MachineStep";
import { ModelStep } from "./components/ModelStep";
import { ProfileStep } from "./components/ProfileStep";
import { WelcomeHeader } from "./components/WelcomeChrome";
import {
  appendCustomInterest,
  buildOnboardingCompletePayload,
  buildReviewGeneralSettingsPayload,
  canAdvanceWelcomeScreen,
  createInitialWelcomeDraft,
  isVerifiedRealModel,
  mergeBootstrapIntoDraft,
  pickRandomBotName,
  pickRandomPresetAvatarId,
  resolveWelcomeNextLabel,
  selectPresetAvatar,
  toggleDraftInterest,
  type WelcomeDraft,
} from "./welcome-draft";
import { ApiRequestError } from "@/lib/api";
import { authErrorStatus, useBootstrap } from "@/lib/auth";
import { queryKeys } from "@/lib/query-keys";
import { MachineInstallationDialog } from "@/features/settings";

export function WelcomePage() {
  const [params] = useSearchParams();
  const review = params.get("mode") === "review";
  const bootstrap = useBootstrap();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [steps, setSteps] = useState([0]);
  const screen = steps.at(-1)!;
  const go = (step: number) => setSteps([...steps, step]);
  const checkModel = useMutation({
    mutationFn: () =>
      queryClient.fetchQuery({
        queryKey: queryKeys.settingsModel,
        queryFn: settingsApi.modelConfig,
        staleTime: 0,
        retry: false,
      }),
    onSettled: (config) => go(isVerifiedRealModel(config) ? 5 : 4),
  });
  const [avatarGroup, setAvatarGroup] = useState(0);
  const [showImport, setShowImport] = useState(false);
  const [skipPrompt, setSkipPrompt] = useState(false);
  const [customTopic, setCustomTopic] = useState("");
  const [profileConflict, setProfileConflict] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [draft, setDraft] = useState<WelcomeDraft>(createInitialWelcomeDraft);
  useEffect(() => {
    if (!bootstrap.data) return;
    setDraft((current) => mergeBootstrapIntoDraft(current, bootstrap.data));
  }, [bootstrap.data]);
  useEffect(() => {
    if (bootstrap.data && !bootstrap.data.needs_onboarding && !review)
      navigate("/chat", { replace: true });
  }, [bootstrap.data, navigate, review]);
  const complete = useMutation({
    mutationFn: async () => {
      if (review) {
        // DEF-01 边界：review 模式沿用 buildReviewGeneralSettingsPayload，预设头像清空 avatarUrl 时不提交 avatar_url。
        await settingsApi.updateGeneralSettings(buildReviewGeneralSettingsPayload(draft));
        return authApi.bootstrap();
      }
      return onboardingApi.completeOnboarding(buildOnboardingCompletePayload(draft));
    },
    onSuccess: async (result) => {
      setProfileConflict(false);
      queryClient.setQueryData(queryKeys.bootstrap, result);
      await queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap });
      navigate("/chat", { replace: true });
    },
    onError: (error) => {
      if (error instanceof ApiRequestError && error.code === "VERSION_CONFLICT") {
        setProfileConflict(true);
        setSteps((visited) => visited.slice(0, -1));
      }
      toast(error instanceof Error ? error.message : "保存失败", "error");
    },
  });
  const skip = useMutation({
    mutationFn: () => onboardingApi.completeOnboarding({ action: "skip" }),
    onSuccess: (result) => {
      setSkipPrompt(false);
      queryClient.setQueryData(queryKeys.bootstrap, result);
      navigate("/chat", { replace: true });
    },
    onError: (error) => {
      setSkipPrompt(false);
      toast(error instanceof Error ? error.message : "暂时无法跳过", "error");
    },
  });
  const canNext = canAdvanceWelcomeScreen(screen, draft);
  const selectAvatar = async (file?: File) => {
    if (!file) return;
    setUploading(true);
    try {
      const uploaded = await onboardingApi.uploadAvatar(file);
      const uploadedId = uploaded.id ?? uploaded.avatar?.id;
      if (!uploadedId) throw new Error("头像上传未返回引用");
      const uploadedUrl = uploaded.url ?? uploaded.avatar?.url;
      setDraft((current) => ({
        ...current,
        avatar: { kind: "upload", id: uploadedId },
        avatarUrl: uploadedUrl ?? URL.createObjectURL(file),
      }));
    } catch (error) {
      toast(error instanceof Error ? error.message : "头像上传失败", "error");
    } finally {
      setUploading(false);
    }
  };
  const folders = useQuery({
    queryKey: queryKeys.welcomeMemoryTree,
    queryFn: memoriesApi.memoryTree,
    enabled: showImport,
    retry: false,
  });
  const busy = complete.isPending || skip.isPending || checkModel.isPending || uploading;
  const back = () => {
    if (!busy && steps.length > 1) setSteps(steps.slice(0, -1));
  };
  useShortcut(screen > 0 && !skipPrompt && !showImport ? "escape" : null, back, {
    allowInInput: true,
    description: "返回上一步",
  });
  if (bootstrap.isPending)
    return (
      <div className="flex min-h-dvh items-center justify-center">
        <Sun className="animate-pulse text-warm" />
      </div>
    );
  if (bootstrap.isError) {
    if (authErrorStatus(bootstrap.error) === 401) return <Navigate to="/login" replace />;
    return (
      <div className="flex min-h-dvh items-center justify-center">
        <Button variant="secondary" onClick={() => void bootstrap.refetch()}>
          重试
        </Button>
      </div>
    );
  }
  if (!bootstrap.data) return null;
  const current = screen;
  const next = () => {
    if (busy || !canNext) return;
    if (current === 3) checkModel.mutate();
    else if (current < 7) go(current + 1);
    else complete.mutate();
  };
  const screenContent = [
    <OwnerNameStep
      key="owner"
      ownerName={draft.ownerName}
      onOwnerNameChange={(value) => setDraft((current) => ({ ...current, ownerName: value }))}
    />,
    <BotNameStep
      key="bot"
      ownerName={draft.ownerName}
      botName={draft.botName}
      onBotNameChange={(value) => setDraft((current) => ({ ...current, botName: value }))}
      onRandomBotName={() =>
        setDraft((value) => ({
          ...value,
          botName: pickRandomBotName(),
        }))
      }
    />,
    <AvatarStep
      key="avatar"
      botName={draft.botName}
      avatar={draft.avatar}
      avatarUrl={draft.avatarUrl}
      avatarGroup={avatarGroup}
      uploading={uploading}
      onSelectPreset={(id) => setDraft((value) => selectPresetAvatar(value, id))}
      onCycleGroup={() => setAvatarGroup((value) => (value + 1) % 2)}
      onRandomPreset={() =>
        setDraft((value) => selectPresetAvatar(value, pickRandomPresetAvatarId()))
      }
      onUploadFile={(file) => void selectAvatar(file)}
    />,
    <InterestsStep
      key="interest"
      botName={draft.botName}
      interests={draft.interests}
      bio={draft.bio}
      customTopic={customTopic}
      onToggleTopic={(topic) =>
        setDraft((value) => ({
          ...value,
          interests: toggleDraftInterest(value.interests, topic),
        }))
      }
      onBioChange={(bio) => setDraft((value) => ({ ...value, bio }))}
      onCustomTopicChange={setCustomTopic}
      onAddCustomTopic={() => {
        const result = appendCustomInterest(draft.interests, customTopic);
        if (!result.added) return;
        setDraft((value) => ({ ...value, interests: result.interests }));
        setCustomTopic("");
      }}
      onOpenImport={() => setShowImport(true)}
    />,
    <ModelStep key="model" onConnected={next} onContinue={next} />,
    <MachineStep
      key="machine"
      onSelected={(role) => setDraft((value) => ({ ...value, machineRole: role }))}
      renderInstallDialog={(dialogProps) => <MachineInstallationDialog {...dialogProps} />}
    />,
    <ProfileStep
      key="profile"
      draft={draft}
      setDraft={setDraft}
      onImport={() => setShowImport(true)}
      conflict={profileConflict}
      review={review}
    />,
    <StartStep
      key="start"
      ownerName={draft.ownerName}
      avatar={draft.avatar}
      avatarUrl={draft.avatarUrl}
    />,
  ][current]!;
  const nextLabel = resolveWelcomeNextLabel(current, draft, review);
  return (
    <main className="min-h-dvh text-foreground">
      <WelcomeHeader
        screen={current}
        onBack={back}
        onSkip={() => (review ? navigate("/chat", { replace: true }) : setSkipPrompt(true))}
        disabled={complete.isPending || skip.isPending}
        skipLabel={review ? "返回" : "跳过初见"}
      />
      <div className="mx-auto flex min-h-[calc(100dvh-132px)] w-full max-w-[620px] flex-col justify-center px-6 py-8 sm:px-10">
        <div className="animate-fade">{screenContent}</div>
      </div>
      <footer className="safe-bottom mx-auto flex w-full max-w-[620px] gap-2 px-6 pb-6 sm:px-10">
        <Button
          aria-label={nextLabel}
          className="h-14 w-full text-base"
          variant="brand"
          disabled={!canNext || complete.isPending || skip.isPending}
          onClick={next}
        >
          {nextLabel}
          <ChevronRight />
        </Button>
      </footer>
      {showImport && (
        <MemoryImportDialog
          folders={folders.data?.folders ?? []}
          onClose={() => setShowImport(false)}
          onImported={() => setShowImport(false)}
        />
      )}
      <ConfirmDialog
        open={skipPrompt}
        title="跳过初见？"
        description="之后可以从设置重新进入。"
        confirmLabel="跳过"
        pending={skip.isPending}
        onClose={() => setSkipPrompt(false)}
        onConfirm={() => skip.mutate()}
      />
    </main>
  );
}
