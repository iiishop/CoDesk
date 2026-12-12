import * as CoDesk from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/service";
import type { Status } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";

export const DOWNLOAD_LANE_OPTIONS = [1, 2, 4, 8, 16] as const;
export type DownloadLanes = (typeof DOWNLOAD_LANE_OPTIONS)[number];
export const DEFAULT_DOWNLOAD_LANES: DownloadLanes = 8;

export function isValidDownloadLanes(lanes: number): lanes is DownloadLanes {
  return (
    Number.isInteger(lanes) &&
    (DOWNLOAD_LANE_OPTIONS as readonly number[]).includes(lanes)
  );
}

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
  setDownloadLanes(lanes: number): Promise<void>;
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
  setDownloadLanes: (lanes: number) => CoDesk.SetDownloadLanes(lanes),
  setPreviewUpdates: (enabled: boolean) => CoDesk.SetPreviewUpdates(enabled),
};
