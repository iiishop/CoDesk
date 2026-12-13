const sections = [
  ["today", "今日概览"],
  ["batches", "待审批与提醒"],
  ["timeline", "事件脉络"],
] as const;

export function WorkbenchTabs({ tab, count, select }: {
  tab: string;
  count: number | null;
  select: (value: string) => void;
}) {
  const current = tab === "inbox" ? "batches" : tab;
  return (
    <div className="cd-m4-topbar">
      <h2 className="cd-island-title">今日工作台</h2>
      <div className="cd-segmented" role="tablist" aria-label="工作台分栏">
        {sections.map(([value, label], index) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={current === value}
            tabIndex={current === value ? 0 : -1}
            className="cd-segmented-btn cd-tabular"
            onClick={() => select(value)}
            onKeyDown={event => {
              const next = {
                ArrowLeft: (index + sections.length - 1) % sections.length,
                ArrowRight: (index + 1) % sections.length,
                Home: 0,
                End: sections.length - 1,
              }[event.key];
              if (next === undefined) return;
              event.preventDefault();
              event.currentTarget.parentElement?.querySelectorAll("button")[next].focus();
              select(sections[next][0]);
            }}
          >
            {label}{value === "batches" && count !== null && ` · ${count}`}
          </button>
        ))}
      </div>
    </div>
  );
}
