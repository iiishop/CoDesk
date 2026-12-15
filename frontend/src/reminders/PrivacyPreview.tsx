import { BrandGlyph } from "../components/Icons";
import { labelNativeChannelState } from "../services/eventClient";
import "./reminders.css";

export function PrivacyPreview({ native }: { native: string }) {
  const state = labelNativeChannelState(native);
  return (
    <section className="as-source reminder-preview">
      <div className="as-head">
        <strong>系统通知预览</strong>
        <small>锁屏</small>
      </div>
      <b>
        <BrandGlyph size={16} />
        CoDesk
      </b>
      <p>打开 CoDesk 查看提醒。</p>
      <small>{state.label || "系统通知未开启"} · 工作台仍可查看</small>
    </section>
  );
}
