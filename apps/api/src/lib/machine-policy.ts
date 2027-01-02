import type { MachineBrowserInput, MachineMaintenance } from "@shiguang/shared";
import { badRequest } from "./api-error";
import { isSafeExternalUrl } from "./url";

export function assertMaintenanceConfirm(id: string, input: MachineMaintenance): void {
  if (input.action === "uninstall" && input.confirm !== id) {
    throw badRequest("请确认卸载目标设备");
  }
}

export function assertOwnerBrowserInput(input: MachineBrowserInput): void {
  if (input.action === "resume") throw badRequest("请显式交还控制权");
  if (input.url !== undefined && !isSafeExternalUrl(input.url)) {
    throw badRequest("需要有效的公开网页地址");
  }
  if (input.spaceId !== undefined && input.spaceId > 2) throw badRequest("无效的浏览器空间");
}
