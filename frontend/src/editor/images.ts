import type { NodeViewConstructor } from "@milkdown/kit/prose/view";

export interface DocumentImages {
  archive(file: File): Promise<string>;
  read(path: string): Promise<string>;
}

export function imagePath(path: string) {
  if (!/^assets\/[a-f0-9]{64}\.(png|jpe?g|webp)$/.test(path))
    throw new Error("无效的本地图片路径");
  return path;
}

export function imageView(read: DocumentImages["read"]): NodeViewConstructor {
  return (node) => {
    const dom = new Image();
    dom.alt = node.attrs.alt || "本地图片";
    let active = true;
    async function load() {
      try {
        const url = await read(imagePath(node.attrs.src));
        if (!/^data:image\/(png|jpeg|webp);base64,[a-zA-Z0-9+/]+=*$/.test(url))
          throw new Error("无效图片");
        if (active) dom.src = url;
      } catch {
        dom.alt += "（图片不可用）";
      }
    }
    void load();
    return {
      dom,
      destroy() {
        active = false;
      },
    };
  };
}
