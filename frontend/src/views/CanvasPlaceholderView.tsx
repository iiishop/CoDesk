import { CanvasIcon } from "../components/Icons";
import type { AppRoute } from "../state/router";

interface CanvasPlaceholderViewProps {
  onNavigate: (route: AppRoute) => void;
}

export function CanvasPlaceholderView({
  onNavigate,
}: CanvasPlaceholderViewProps) {
  return (
    <section
      className="cd-island cd-island--centered"
      aria-labelledby="canvas-title"
    >
      <div className="cd-island-header">
        <div className="cd-island-title-group">
          <span className="cd-icon-seal" aria-hidden="true">
            <CanvasIcon size={20} />
          </span>
          <h2 id="canvas-title" className="cd-hero-title">
            共享空间
          </h2>
        </div>
        <span className="cd-badge cd-badge--neutral">后续版本开放</span>
      </div>

      <p className="cd-hero-desc">
        无边视觉画布将在后续版本开放，支持将其他软件页面与截图引入同一空间，并用画笔完成共享标注。
      </p>

      <div className="cd-actions">
        <button
          type="button"
          className="cd-btn"
          onClick={() => onNavigate("workspace")}
        >
          返回工作台
        </button>
      </div>
    </section>
  );
}
