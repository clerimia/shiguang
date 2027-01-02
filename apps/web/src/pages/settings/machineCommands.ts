// 兼容重导出：计划在 P7-03 中下线，届时调用方统一直接引用 @/lib/machine-commands。
export {
  buildInstallCommand,
  buildSshPushCommand,
  linuxInstaller,
  resolveInstallPlatform,
  resolveTicketCommand,
  validateSshTarget,
  type DeviceOs,
  type InstallTicketPlatformInput,
  type InstallUser,
  type ParsedSshTarget,
  type ResolvedInstallPlatform,
} from "@/lib/machine-commands";
