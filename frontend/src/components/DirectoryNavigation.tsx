import { useEffect, useRef, useState } from "react";
import {
  categories,
  type Category,
} from "../views/organization/directoryModel";
import { labelEntityKind } from "../views/organization/orgLabels";
import {
  CheckStrokeIcon,
  ChevronDownIcon,
  OrganizationIcon,
  ProjectIcon,
  TeamIcon,
  TopicIcon,
} from "./Icons";

const icons = {
  person: TeamIcon,
  organization: OrganizationIcon,
  project: ProjectIcon,
  topic: TopicIcon,
};
interface Props {
  category?: string;
  choose: (category: Category) => void;
  crumb?: boolean;
  collapsed?: boolean;
}
export function DirectoryNavigation({
  category,
  choose,
  crumb,
  collapsed,
}: Props) {
  const [open, setOpen] = useState(!!category && !crumb && !collapsed);
  const trigger = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const [mobile, setMobile] = useState(() => window.innerWidth < 640);
  useEffect(() => {
    const resize = () => setMobile(window.innerWidth < 640);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const popup = crumb || collapsed || mobile;
  useEffect(() => {
    setOpen(!!category && !popup);
  }, [category, popup]);
  useEffect(() => {
    if (!open || !popup) return;
    (
      root.current?.querySelector<HTMLElement>('[aria-current="page"]') ??
      root.current?.querySelector<HTMLElement>(".pf-options button")
    )?.focus();
    function dismiss(e: PointerEvent) {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    }
    function escape(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.stopImmediatePropagation();
        setOpen(false);
        trigger.current?.focus();
      }
    }
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open, popup]);
  const label = labelEntityKind(category ?? "person");
  const id = crumb ? "pf-crumb-options" : "pf-nav-options";
  return (
    <div className={crumb ? "pf-crumb" : "pf-nav"} ref={root}>
      <button
        type="button"
        ref={trigger}
        className={crumb ? "pf-trigger" : "cd-nav-link pf-trigger"}
        aria-label={crumb ? "切换分类，当前" + label : "组织与人"}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        {crumb ? (
          <>
            组织与人 <span>/</span> {label}
          </>
        ) : (
          <>
            <span className="cd-nav-icon">
              <OrganizationIcon />
            </span>
            <span className="cd-nav-label">组织与人</span>
            <span className="cd-nav-tooltip" aria-hidden="true">
              组织与人
            </span>
          </>
        )}
        {!collapsed && <ChevronDownIcon />}
      </button>
      {open && (
        <div
          id={id}
          className={"pf-options " + (popup ? "pf-popup" : "")}
          role="group"
          aria-label="组织与人分类"
        >
          {categories.map((k) => {
            const Icon = icons[k];
            return (
              <button
                key={k}
                aria-current={category === k ? "page" : undefined}
                onClick={() => {
                  if (popup) setOpen(false);
                  choose(k);
                }}
              >
                <Icon size={15} />
                {labelEntityKind(k)}
                {category === k && <CheckStrokeIcon size={14} />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
