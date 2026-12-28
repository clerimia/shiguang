import type { Channel } from "@shiguang/shared";
import { feishuChannelAdapter } from "./feishu";
import type { ChannelAdapter, ChannelRootSpec } from "./types";
import { webChannelAdapter } from "./web";

const ADAPTERS: Record<Channel, ChannelAdapter<never>> = {
  web: webChannelAdapter as ChannelAdapter<never>,
  feishu: feishuChannelAdapter as ChannelAdapter<never>,
};

export const getChannelAdapter = <TSecrets = unknown>(channel: Channel): ChannelAdapter<TSecrets> =>
  ADAPTERS[channel] as unknown as ChannelAdapter<TSecrets>;

export const getChannelRootSpec = (channel: Channel): ChannelRootSpec => ADAPTERS[channel].root;

export const resolveOutboxTargetChannel = (targetChannel: string): Channel | null => {
  if (targetChannel === "chat:web") return "web";
  if (targetChannel === "chat:feishu") return "feishu";
  return null;
};
