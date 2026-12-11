import type { AppRoute } from "../state/router";

interface CanvasPlaceholderViewProps {
  onNavigate: (route: AppRoute) => void;
}

export function CanvasPlaceholderView({
  onNavigate,
}: CanvasPlaceholderViewProps) {
  return (
    <section
      className="cd-card cd-placeholder"
      aria-labelledby="canvas-placeholder-title"
    >
      <div className="cd-card-header">
        <h2 id="canvas-placeholder-title" className="cd-card-title">
          共享空间与无边画布（v0.1 路由占位）
        </h2>
        <span className="cd-pill">待后续里程碑接入</span>
      </div>
      <p className="cd-muted">
        该区域预留给人类与 Personal Agent
        共同使用的可视化画布、跨模块内容组合与共享标注层。当前 v0.1
        脚手架仅验证路由切换与壳层状态隔离。
      </p>
      <div className="cd-actions">
        <button
          type="button"
          className="cd-btn"
          onClick={() => onNavigate("workspace")}
        >
          返回核心工作台
        </button>
      </div>
    </section>
  );
}
