export const sample = [
  "# 项目周报",
  "",
  "## 本周交付",
  "",
  "- [ ] 核对评审记录",
  "",
  "|事项|负责人|",
  "|---|---|",
  "|中文  空格 \\| 示例|\x60a\\|b\x60|",
  "",
  "![附件](assets/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png)",
  "",
  "~~~mermaid",
  "flowchart LR",
  "A[整理] --> B[复核] --> C[归档]",
  "~~~",
  "",
  "[负责人](codesk://entity/demo)",
  "",
].join("\n");

export function sampleImage() {
  const canvas = document.createElement("canvas");
  canvas.width = 240;
  canvas.height = 48;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#eef3ff";
  ctx.fillRect(0, 0, 240, 48);
  ctx.fillStyle = "#3a63e6";
  [18, 25, 16, 30, 38, 31, 35].forEach((h, i) =>
    ctx.fillRect(12 + i * 32, 44 - h, 24, h),
  );
  return canvas.toDataURL();
}
