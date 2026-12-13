import { bytesToBase64 } from "../services/canvasClient";
import {
  createOperationId,
  emptyRef,
  type WorkspaceClient,
} from "../services/workspaceClient";
import { imagePath } from "./images";

export function archiveImage(
  workspace: Pick<WorkspaceClient, "archive">,
  folder = "root",
) {
  return async (file: File) => {
    const ext = /\.(png|jpe?g|webp)$/i.exec(file.name)?.[1].toLowerCase();
    if (!ext || file.type !== "image/" + (ext === "jpg" ? "jpeg" : ext))
      throw new Error("请选择 PNG、JPEG 或 WebP 图片");
    const operationId = createOperationId("arch");
    const receipt = await workspace.archive({
      operationId,
      folder,
      name: operationId + "." + ext,
      base: emptyRef(),
      data: bytesToBase64(new Uint8Array(await file.arrayBuffer())),
    });
    if (!/^[a-f0-9]{64}$/.test(receipt.hash)) throw new Error("图片归档失败");
    return imagePath("assets/" + receipt.hash + "." + ext);
  };
}
