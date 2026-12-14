import type { FileOutcome, ImportFile } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { bytesToBase64 } from "../services/canvasClient";
import { createOperationId, emptyRef } from "../services/workspaceClient";

export interface ArchiveItem {
  operationId: string;
  name: string;
  ext: string;
  status: "pending" | "ready" | "low_confidence" | "pending_vision" | "error" | "unknown";
  docId?: string;
  error?: string;
  retry?: ImportFile;
}

const limit = 100 * 1024 * 1024;
const tooLarge = "原件超过 100 MiB，请拆分文件后重试";

// Wails also carries raw storage errors. Only show known public messages verbatim.
const fileErrors = new Set([
  tooLarge,
  "文件为空，请补充内容后重试",
  "无法识别文本编码，请另存为 UTF-8 后重试",
  "UTF-16 文本不完整，请检查原文并另存为 UTF-8 后重试",
  "文本含空字符，请检查编码并移除空字符，另存为 UTF-8 后重试",
  "解析结果超过 4 MiB（含传输编码），请拆分文件后重试",
  "无法解析文件，请检查格式、加密状态和文件完整性，或拆分后重试",
  "文档解析超时，请拆分文件后重试",
  "此目录已有同名文件，请重命名或选择其他目录后重试",
]);
const environmentErrors = new Set([
  "无法启动文档隔离环境，请重启应用并检查系统安全设置后重试",
  "文档解析进程异常，请重试或重启应用",
]);

export function planArchive(files: File[]): ArchiveItem[] {
  const eligible = files.filter(f => f.size <= limit);
  const overBatch = eligible.length > 64 || eligible.reduce((sum, f) => sum + f.size, 0) > limit;
  return files.map(file => {
    const error = file.size > limit ? tooLarge : overBatch
      ? "每批最多 64 份、合计 100 MiB，请分批导入" : undefined;
    return {
      operationId: createOperationId("arch"),
      name: file.name,
      ext: (file.name.split(".").pop() || "FILE").toUpperCase(),
      status: error ? "error" : "pending",
      error,
    };
  });
}

export async function prepareArchive(item: ArchiveItem, file: File, folder: string): Promise<ArchiveItem> {
  if (item.status !== "pending") return item;
  try {
    const data = bytesToBase64(new Uint8Array(await file.arrayBuffer()));
    return { ...item, retry: { operationId: item.operationId, name: item.name, folder, data, base: emptyRef() } };
  } catch {
    return { ...item, status: "error", error: "无法读取文件，请检查文件位置和读取权限后重新导入" };
  }
}

export function applyReceipt(item: ArchiveItem, outcomes: FileOutcome[]): ArchiveItem {
  if (item.status !== "pending" || !item.retry) return item;
  const matches = outcomes.filter(o => o?.operationId === item.operationId);
  const outcome = matches.length === 1 ? matches[0] : undefined;
  const result = outcome?.result;
  if (outcome?.error && !result) {
    const error = outcome.error;
    if (fileErrors.has(error)) return { ...item, status: "error", retry: undefined, error };
    return {
      ...item, status: "error",
      error: environmentErrors.has(error) ? error : "保存失败，请检查存储空间和写入权限后重试",
    };
  }
  const state = result?.state;
  if (!outcome?.error && result?.ref?.id &&
      (state === "ready" || state === "pending_vision" || state === "low_confidence")) {
    return { ...item, status: state, docId: result.ref.id, retry: undefined };
  }
  return { ...item, status: "unknown", error: "未收到有效回执，请重试核对归档结果" };
}
