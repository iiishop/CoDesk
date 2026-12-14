import { lookupEntities } from "../../services/entityLookup";
import { useRailDrawer } from "../../components/useRailDrawer";
import { useEffect, useState, type RefObject } from "react";
import type { Entity } from "../../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import {
  PlusIcon,
  ChevronDownIcon,
  TeamIcon,
  ProjectIcon,
  TopicIcon,
  OrganizationIcon,
} from "../../components/Icons";
import type { WorkspaceClient } from "../../services/workspaceClient";
import { labelEntityKind } from "./orgLabels";
import { directoryRows, noFilters, type Category } from "./directoryModel";

export function renderEntityAvatar(entity: Entity, size: "sm" | "lg" = "sm") {
  const Icon = {
    organization: OrganizationIcon,
    team: TeamIcon,
    project: ProjectIcon,
    topic: TopicIcon,
  }[entity.kind];
  return (
    <span
      className={"cd-avatar " + (size === "lg" ? "cd-avatar--lg" : "")}
      aria-hidden="true"
    >
      {Icon ? (
        <Icon size={size === "lg" ? 20 : 15} />
      ) : (
        Array.from(entity.name.trim())[0]
      )}
    </span>
  );
}
interface Props {
  entities: Entity[];
  category: Category;
  drawerButton: RefObject<HTMLButtonElement | null>;
  drawerOpen: boolean;
  dismissDrawer: () => void;
  setDrawerOpen: (v: boolean) => void;
  create: (kind: string, org?: Entity) => void;
  workspace: WorkspaceClient;
  loadingList: boolean;
  listError: string;
  agreedCountByEntity: Map<string, number>;
  selected: Entity | null;
  select: (id: string, origin?: Entity, reset?: boolean) => void;
  retry: () => void;
}
export function Directory({
  entities,
  category,
  drawerButton,
  drawerOpen,
  dismissDrawer,
  setDrawerOpen,
  create,
  workspace,
  loadingList,
  listError,
  agreedCountByEntity,
  selected,
  select,
  retry,
}: Props) {
  const [filters, setFilters] = useState(noFilters);
  const [search, setSearch] = useState("");
  const [result, setResult] = useState<{
    query: string;
    snapshot: Entity[];
    hits?: Entity[];
  }>();
  const query = search.trim();
  useEffect(() => {
    setResult(undefined);
    if (!query || loadingList || listError) return;
    let active = true;
    const timer = setTimeout(() => {
      lookupEntities(workspace, query).then(
        (hits) => {
          if (active) setResult({ query, snapshot: entities, hits });
        },
        () => {
          if (active) setResult({ query, snapshot: entities });
        },
      );
    }, 180);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [workspace, query, entities, loadingList, listError]);
  const current =
    !loadingList &&
    !listError &&
    result?.query === query &&
    result.snapshot === entities
      ? result
      : undefined;
  const searchError = current && !current.hits;
  const searching = query && !current;
  const rows = query
    ? (current?.hits ?? [])
    : directoryRows(entities, category, filters);
  const rail = useRailDrawer(drawerOpen, setDrawerOpen, drawerButton);
  const [closed, setClosed] = useState(new Set<string>());
  const orgs = entities.filter((e) => e.kind === "organization");
  const teams = entities.filter((e) => e.kind === "team");
  const tags = new Set(
    directoryRows(entities, category, noFilters).flatMap((e) => e.tags ?? []),
  );
  if (filters.tag) tags.add(filters.tag);
  useEffect(() => {
    if (loadingList || listError) return;
    if (
      filters.organizationId &&
      !orgs.some((e) => e.ref.id === filters.organizationId)
    )
      setFilters({ ...filters, organizationId: "", departmentId: "" });
    else if (
      filters.departmentId &&
      !teams.some(
        (e) =>
          e.ref.id === filters.departmentId &&
          e.organizationId &&
          (!filters.organizationId ||
            filters.organizationId === e.organizationId),
      )
    )
      setFilters({ ...filters, departmentId: "" });
  }, [entities, filters, loadingList, listError]);
  const selectedId = selected?.ref.id;
  const parent =
    selected?.kind === "team" ? selected.organizationId : selectedId;
  useEffect(() => {
    if (parent !== undefined)
      setClosed((prev) => {
        const next = new Set(prev);
        next.delete(parent);
        return next;
      });
  }, [parent, selectedId]);
  useEffect(() => {
    if (loadingList || query) return;
    const list = rail.current?.querySelector(".cd-org-rail-list");
    const item = list?.querySelector('[aria-current="true"]');
    if (list && item) {
      const bounds = list.getBoundingClientRect(),
        rect = item.getBoundingClientRect();
      if (rect.top < bounds.top) list.scrollTop += rect.top - bounds.top;
      else if (rect.bottom > bounds.bottom)
        list.scrollTop += rect.bottom - bounds.bottom;
    }
  }, [selectedId, loadingList, query, parent, closed]);

  const title = labelEntityKind(category);
  const active = !!(
    filters.organizationId ||
    filters.departmentId ||
    filters.tag
  );
  function row(e: Entity, tree = false) {
    const count = agreedCountByEntity.get(e.ref.id);
    const match =
      query &&
      e.aliases?.find(
        (a) =>
          (!a.validFrom || Date.parse(a.validFrom) <= Date.now()) &&
          (!a.validTo || Date.parse(a.validTo) > Date.now()) &&
          a.text.toLowerCase().includes(query.toLowerCase()),
      );
    const role = e.affiliations?.find(
      (a) =>
        a.isCurrent &&
        (query ||
          ((!filters.organizationId ||
            filters.organizationId === a.organizationId) &&
            (!filters.departmentId ||
              filters.departmentId === a.departmentId))),
    );
    const hint =
      e.kind === "team"
        ? e.organizationName || "未归属部门"
        : e.kind === "person"
          ? [role?.organizationName, role?.title].filter(Boolean).join(" · ")
          : e.tags?.slice(0, 2).join(" · ");
    const sub =
      [
        query && labelEntityKind(e.kind),
        hint,
        match && "别名命中：" + match.text,
      ]
        .filter(Boolean)
        .join(" · ") || labelEntityKind(e.kind);
    return (
      <button
        key={e.ref.id}
        title={e.name + " · " + sub}
        aria-current={selectedId === e.ref.id}
        className={
          "cd-entity-row " + (selectedId === e.ref.id ? "is-selected" : "")
        }
        onClick={() => select(e.ref.id, undefined, !!query)}
      >
        {!tree && renderEntityAvatar(e)}
        <span className="cd-ws-row-main">
          <span className="cd-ws-row-title">{e.name}</span>
          {!tree && <span className="cd-ws-row-sub">{sub}</span>}
        </span>
        {!!count && (
          <span className="cd-count-pill" title={count + " 条未完成正式约定"}>
            {count}
          </span>
        )}
      </button>
    );
  }
  const byParent = new Map<string, Entity[]>();
  for (const team of rows) {
    if (team.kind !== "team") continue;
    const children = byParent.get(team.organizationId) ?? [];
    children.push(team);
    byParent.set(team.organizationId, children);
  }
  const branches = [...orgs, undefined]
    .map((org) => ({ org, kids: byParent.get(org?.ref.id ?? "") ?? [] }))
    .filter(
      ({ org, kids }) =>
        !filters.tag || kids.length || org?.tags?.includes(filters.tag),
    );
  function tree() {
    return branches.map(({ org, kids }) => {
      const id = org?.ref.id ?? "",
        name = org?.name ?? "未归属部门",
        open = !closed.has(id);
      function toggle() {
        const next = new Set(closed);
        if (open) next.add(id);
        else next.delete(id);
        setClosed(next);
      }
      return (
        <div className="pf-branch" key={id}>
          <div className="pf-flex">
            <button
              className="cd-icon-btn"
              aria-expanded={open}
              aria-label={(open ? "收起" : "展开") + name}
              onClick={toggle}
            >
              <ChevronDownIcon />
            </button>
            {org ? (
              row(org, true)
            ) : (
              <button
                className="pf-loose"
                aria-expanded={open}
                onClick={toggle}
              >
                未归属部门
              </button>
            )}
            <button
              className="cd-icon-btn"
              aria-label={org ? "在" + name + "新建部门" : "新建未归属部门"}
              onClick={() => create("team", org)}
            >
              <PlusIcon />
            </button>
          </div>
          {open && (
            <div className="pf-children">
              {kids.map((e) => row(e, true))}
              {!kids.length && (
                <small>{filters.tag ? "没有匹配的部门" : "暂无部门"}</small>
              )}
            </div>
          )}
        </div>
      );
    });
  }
  const treeMode = !query && category === "organization";
  const total = treeMode
    ? branches.reduce((n, b) => n + b.kids.length + Number(!!b.org), 0)
    : rows.length;
  return (
    <>
      <div className="cd-mobile-rail-bar" inert={drawerOpen}>
        <button
          className="cd-btn cd-btn--sm"
          ref={drawerButton}
          aria-expanded={drawerOpen}
          onClick={() => setDrawerOpen(true)}
        >
          {title}目录 <ChevronDownIcon />
        </button>
        <button className="pf-action" onClick={() => create(category)}>
          新建{title}
        </button>
      </div>
      {drawerOpen && <div className="cd-rail-veil" onClick={dismissDrawer} />}
      <aside
        ref={rail}
        aria-label="实体目录"
        className={"cd-org-rail " + (drawerOpen ? "is-drawer-open" : "")}
      >
        <div className="pf-pair">
          <h2>{query ? "跨分类搜索" : title + "目录"}</h2>
          <div className="pf-flex">
            <button
              className="pf-action pf-new"
              onClick={() => create(category)}
            >
              + 新建{title}
            </button>
            {drawerOpen && (
              <button className="pf-action" onClick={dismissDrawer}>
                关闭
              </button>
            )}
          </div>
        </div>
        <input
          className="cd-recessed-input"
          type="search"
          aria-label="跨分类搜索"
          placeholder="搜索所有分类…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && search && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.stopPropagation();
              setSearch("");
            }
          }}
        />
        {!query && (
          <>
            {category === "person" && (
              <div className="pf-flex">
                <select
                  aria-label="按组织筛选"
                  className="cd-select"
                  value={filters.organizationId}
                  onChange={(e) =>
                    setFilters({
                      ...filters,
                      organizationId: e.target.value,
                      departmentId: "",
                    })
                  }
                >
                  <option value="">全部组织</option>
                  {orgs.map((e) => (
                    <option key={e.ref.id} value={e.ref.id}>
                      {e.name}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="按部门筛选"
                  className="cd-select"
                  value={filters.departmentId}
                  onChange={(e) =>
                    setFilters({ ...filters, departmentId: e.target.value })
                  }
                >
                  <option value="">全部部门</option>
                  {teams
                    .filter(
                      (e) =>
                        e.organizationId &&
                        (!filters.organizationId ||
                          filters.organizationId === e.organizationId),
                    )
                    .map((e) => (
                      <option key={e.ref.id} value={e.ref.id}>
                        {e.name}
                        {!filters.organizationId && " · " + e.organizationName}
                      </option>
                    ))}
                </select>
              </div>
            )}
            <select
              className="cd-select"
              aria-label="按标签筛选"
              value={filters.tag}
              onChange={(e) => setFilters({ ...filters, tag: e.target.value })}
            >
              <option value="">全部标签</option>
              {Array.from(tags, (t) => (
                <option key={t} value={t}>
                  标签 · {t}
                </option>
              ))}
            </select>
          </>
        )}
        <div className="cd-rail-meta">
          <span aria-live="polite">
            {listError || searchError
              ? "未能核实档案"
              : searching
                ? "搜索中…"
                : query
                  ? "全部分类 · " + total + " 项"
                  : total + " 份档案"}
          </span>
          {(query || active) && (
            <button
              className="pf-action"
              onClick={() => (query ? setSearch("") : setFilters(noFilters))}
            >
              {query ? "清空搜索" : "清空筛选"}
            </button>
          )}
        </div>
        {(listError || searchError) && (
          <div role="alert">
            {listError || "搜索失败"}
            <button className="pf-action" onClick={retry}>
              重试
            </button>
          </div>
        )}
        <div className="cd-org-rail-list">
          {listError || searchError ? null : searching ||
            (loadingList && !entities.length) ? (
            <>
              <div className="cd-skeleton" />
              <div className="cd-skeleton" />
            </>
          ) : treeMode && branches.length ? (
            tree()
          ) : rows.length ? (
            rows.map((e) => row(e))
          ) : (
            <p className="cd-hint">
              {query
                ? "没有匹配「" + query + "」的档案"
                : "没有符合筛选条件的" + title}
            </p>
          )}
        </div>
      </aside>
    </>
  );
}
