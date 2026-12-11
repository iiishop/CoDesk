import * as CoDesk from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/service";
import type { Status } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";

export interface DesktopClient {
  getStatus(): Promise<Status>;
  markReady(): Promise<void>;
  refreshNode(): Promise<void>;
  setNodePath(path: string): Promise<void>;
  installNode(): Promise<void>;
  cancelNodeInstall(): Promise<void>;
  checkUpdate(): Promise<void>;
  downloadUpdate(): Promise<void>;
  cancelUpdate(): Promise<void>;
  installUpdate(): Promise<void>;
  setPreviewUpdates(enabled: boolean): Promise<void>;
}

export const wailsDesktopClient: DesktopClient = {
  getStatus: () => CoDesk.GetStatus(),
  markReady: () => CoDesk.MarkReady(),
  refreshNode: () => CoDesk.RefreshNode(),
  setNodePath: (path: string) => CoDesk.SetNodePath(path),
  installNode: () => CoDesk.InstallNode(),
  cancelNodeInstall: () => CoDesk.CancelNodeInstall(),
  checkUpdate: () => CoDesk.CheckUpdate(),
  downloadUpdate: () => CoDesk.DownloadUpdate(),
  cancelUpdate: () => CoDesk.CancelUpdate(),
  installUpdate: () => CoDesk.InstallUpdate(),
  setPreviewUpdates: (enabled: boolean) => CoDesk.SetPreviewUpdates(enabled),
};
