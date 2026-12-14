import { useEffect, useRef, type ReactNode } from "react";
import { membersOf } from "./directoryModel";
import { renderEntityAvatar } from "./Directory";
import type {
  Entity,
  Affiliation,
  ObjectLink,
} from "../../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { CopyButton } from "../../components/CopyButton";
import { EditIcon, PlusIcon } from "../../components/Icons";
import { groups, methods, type Mode } from "./ProfileEditor";

function jobRow(a: Affiliation) {
  const dates = [
    a.validFrom.slice(0, 10),
    a.validTo.slice(0, 10) || (a.validFrom && a.isCurrent ? "至今" : ""),
  ]
    .filter(Boolean)
    .join(" — ");
  return (
    <div className="pf-job" key={JSON.stringify(a)}>
      {a.isCurrent ? (
        <span className="pf-chip pf-accent">现任</span>
      ) : (
        <span className="pf-dot" />
      )}
      <div>
        <b>
          {[a.organizationName, a.departmentName].filter(Boolean).join(" / ")}
        </b>{" "}
        {a.title && <span className="pf-chip">{a.title}</span>}
        <small>{[dates, a.note].filter(Boolean).join(" · ")}</small>
      </div>
    </div>
  );
}
function Jobs({ jobs }: { jobs: Affiliation[] }) {
  const history = jobs
    .filter((a) => !a.isCurrent)
    .sort(
      (a, b) =>
        b.validTo.localeCompare(a.validTo) ||
        b.validFrom.localeCompare(a.validFrom),
    );
  const details = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const node = details.current;
    const stage = node?.closest(".cd-org-stage");
    if (!node || !stage || typeof ResizeObserver === "undefined") return;
    let previous: boolean | undefined;
    const observer = new ResizeObserver(() => {
      const wide = stage.clientWidth > 700;
      if (wide !== previous) node.open = wide;
      previous = wide;
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, [history.length]);
  return (
    <>
      {jobs.filter((a) => a.isCurrent).map(jobRow)}
      {!!history.length && (
        <details ref={details}>
          <summary>历史履历 · 曾任 ({history.length})</summary>
          {history.map(jobRow)}
        </details>
      )}
    </>
  );
}
function ContactRow({
  contact: c,
}: {
  contact: NonNullable<Entity["contacts"]>[number];
}) {
  const target = useRef<HTMLSpanElement>(null);
  return (
    <div className="pf-pair">
      <div>
        <small>
          {[methods[c.kind], c.label].filter(Boolean).join(" · ")}{" "}
          {c.isPrimary && <span className="pf-chip pf-accent">常用</span>}
        </small>
        <span ref={target}>{c.value}</span>
      </div>
      <CopyButton
        value={c.value}
        label={"复制" + methods[c.kind] + " " + c.value}
        target={target}
      />
    </div>
  );
}
const add = {
  affiliations: "添加任职",
  contacts: "添加联系方式",
  aliases: "添加别名",
  attributes: "添加属性",
};
interface Relations {
  entities: Entity[];
  links: ObjectLink[];
  selectPerson: (id: string) => void;
  createTeam: () => void;
  documents: () => void;
}
function Related({
  entity: e,
  entities,
  links,
  selectPerson,
  createTeam,
  documents,
}: Relations & { entity: Entity }) {
  const members = e.kind === "organization" || e.kind === "team";
  const linked = new Set(
    links
      .flatMap((l) => [l.source, l.target])
      .filter((r) => r.kind === "entity")
      .map((r) => r.id),
  );
  const people = members
    ? membersOf(entities, e)
    : entities.filter((p) => p.kind === "person" && linked.has(p.ref.id));
  return (
    <section className="pf-wide">
      <div className="pf-pair">
        <h3>
          {members ? "现任人员" : "关联人员"} ({people.length})
        </h3>
        {e.kind === "organization" && (
          <button className="pf-action" onClick={createTeam}>
            + 新建部门
          </button>
        )}
        {!members && (
          <button className="pf-action" onClick={documents}>
            查看关联文档
          </button>
        )}
      </div>
      <div className="pf-members">
        {people.length === 0 && (
          <small>{members ? "暂无现任人员" : "暂无关联人员"}</small>
        )}
        {people.map((p) => {
          const roles = p.affiliations?.filter((a) => a.isCurrent);
          const caption = members
            ? roles
                ?.filter((a) =>
                  e.kind === "team"
                    ? a.departmentId === e.ref.id
                    : a.organizationId === e.ref.id,
                )
                .map((a) =>
                  [e.kind === "organization" && a.departmentName, a.title]
                    .filter(Boolean)
                    .join(" · "),
                )
                .filter(Boolean)
                .join("、")
            : roles?.[0]?.organizationName;
          return (
            <button key={p.ref.id} onClick={() => selectPerson(p.ref.id)}>
              {renderEntityAvatar(p)}
              <span>
                <b>{p.name}</b>
                <small>{caption || "人物"}</small>
              </span>
              <span aria-hidden="true">›</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
export function ProfileDetails({
  entity: e,
  mode,
  edit,
  editor,
  relations,
  ...related
}: Relations & {
  entity: Entity;
  mode?: Mode;
  edit: (mode: Mode) => void;
  editor: ReactNode;
  relations: ReactNode;
}) {
  return (
    <div className="pf-grid">
      <section className="pf-wide">
        {mode === "basic" ? (
          editor
        ) : (
          <>
            <div className="pf-pair">
              <div className="pf-flex">
                {e.kind === "team" && (
                  <span className="pf-chip pf-accent">
                    {e.organizationName
                      ? "所属组织 · " + e.organizationName
                      : "未关联组织"}
                  </span>
                )}
                {e.tags?.map((t) => (
                  <span className="pf-chip" key={t}>
                    {t}
                  </span>
                ))}
              </div>
              <button
                className="pf-action"
                data-edit="basic"
                onClick={() => edit("basic")}
              >
                <EditIcon size={13} />
                {e.kind === "team" ? "编辑常用资料" : "编辑简介和标签"}
              </button>
            </div>
            {e.bio && <p tabIndex={-1} data-source-field="bio">{e.bio}</p>}
          </>
        )}
      </section>
      {relations}
      {e.kind !== "person" && <Related entity={e} {...related} />}
      {(Object.keys(groups) as (keyof typeof groups)[]).map((k) => {
        if (k === "affiliations" && e.kind !== "person") return null;
        if (mode === k)
          return (
            <section className="pf-wide" key={k}>
              {editor}
            </section>
          );
        const has = e[k]?.length;
        return (
          <section key={k} tabIndex={-1} data-source-field={k}>
            <div className="pf-pair">
              <h3>{groups[k]}</h3>
              <button
                className="pf-action"
                data-edit={k}
                aria-label={has ? "编辑" + groups[k] : add[k]}
                onClick={() => edit(k)}
              >
                {has ? (
                  <>
                    <EditIcon size={13} />
                    编辑
                  </>
                ) : (
                  <>
                    <PlusIcon size={13} />
                    {add[k]}
                  </>
                )}
              </button>
            </div>
            {k === "affiliations" && <Jobs jobs={e.affiliations ?? []} />}
            {k === "contacts" &&
              e.contacts
                ?.slice()
                .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary))
                .map((c) => <ContactRow key={JSON.stringify(c)} contact={c} />)}
            {k === "aliases" &&
              e.aliases?.map((a) => (
                <div className="pf-pair" key={JSON.stringify(a)}>
                  <div>
                    {a.text}　{a.scope === "former_name" ? "曾用名" : a.scope}
                  </div>
                  <small>{a.source}</small>
                </div>
              ))}
            {k === "attributes" &&
              e.attributes?.map((a) => (
                <div className="pf-pair" key={JSON.stringify(a)}>
                  <div>
                    {a.key}　{a.value}
                  </div>
                  <small>{a.note}</small>
                </div>
              ))}
          </section>
        );
      })}
    </div>
  );
}
