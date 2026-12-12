import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  Affiliation,
  Alias,
  Attribute,
  Contact,
  Entity,
  EntityDraft,
} from "../../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import {
  emptyRef,
  errorMessage,
  type WorkspaceClient,
} from "../../services/workspaceClient";
import { labelEntityKind } from "./orgLabels";

export const kinds = ["person", "organization", "team", "project", "topic"];
export const methods: Record<string, string> = {
  phone: "手机",
  email: "邮箱",
  wechat: "微信",
  dingtalk: "钉钉",
  feishu: "飞书",
  url: "链接",
  other: "其他",
};
export const groups = {
  affiliations: "任职与从属",
  contacts: "联系方式",
  aliases: "别名与称谓",
  attributes: "自定义属性",
};
type Group = keyof typeof groups;
export type Mode = Group | "basic" | "name" | "new";
const titles = {
  ...groups,
  basic: "常用资料",
  name: "修改展示名",
  new: "新建实体",
};
const labels = {
  affiliations: "任职",
  contacts: "联系方式",
  aliases: "别名",
  attributes: "属性",
};
const parent = { organizationName: "", organizationId: "" };
const job: Affiliation = {
  ...parent,
  departmentName: "",
  departmentId: "",
  isCurrent: true,
  title: "",
  validFrom: "",
  validTo: "",
  note: "",
};
const contact: Contact = {
  kind: "phone",
  value: "",
  label: "",
  isPrimary: false,
};
const alias: Alias = {
  text: "",
  scope: "",
  source: "",
  validFrom: "",
  validTo: "",
};
const attribute: Attribute = { key: "", value: "", note: "" };
const initial: EntityDraft = {
  ref: emptyRef(),
  kind: "person",
  name: "",
  bio: "",
  tags: [],
  ...parent,
  affiliations: [],
  aliases: [],
  contacts: [],
  attributes: [],
};

function LinkField({
  label,
  entities,
  value,
  onChange,
}: {
  label: string;
  entities: Entity[];
  value: string;
  onChange: (name: string, entity?: Entity) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(-1);
  const q = value.trim().toLowerCase();
  const options: (Entity | undefined)[] = entities.filter((e) =>
    e.name.toLowerCase().includes(q),
  );
  if (q && !options.some((e) => e?.name.toLowerCase() === q))
    options.push(undefined);
  const visible = open && !!options.length;
  function pick(e?: Entity) {
    onChange(e?.name ?? value.trim(), e);
    setOpen(false);
  }
  return (
    <div className="pf-link">
      <label>
        {label}
        <input
          className="cd-recessed-input"
          autoComplete="off"
          role="combobox"
          aria-controls={id}
          aria-autocomplete="list"
          aria-expanded={visible}
          aria-activedescendant={
            visible && cursor >= 0 ? id + cursor : undefined
          }
          value={value}
          onFocus={() => {
            setOpen(true);
            setCursor(-1);
          }}
          onBlur={() => setOpen(false)}
          onChange={(e) => {
            onChange(e.target.value);
            setCursor(-1);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape" && open) {
              e.stopPropagation();
              setOpen(false);
            }
            if (options.length && ["ArrowDown", "ArrowUp"].includes(e.key)) {
              e.preventDefault();
              setOpen(true);
              const next =
                e.key === "ArrowDown"
                  ? (cursor + 1) % options.length
                  : cursor <= 0
                    ? options.length - 1
                    : cursor - 1;
              setCursor(next);
              document
                .getElementById(id + next)
                ?.scrollIntoView?.({ block: "nearest" });
            }
            if (e.key === "Enter") {
              e.preventDefault();
              if (visible && cursor >= 0) pick(options[cursor]);
              else setOpen(false);
            }
          }}
        />
      </label>
      {visible && (
        <div role="listbox" id={id}>
          {options.map((e, i) => (
            <button
              type="button"
              key={e?.ref.id ?? "new"}
              role="option"
              id={id + i}
              aria-selected={cursor === i}
              tabIndex={-1}
              onMouseDown={(ev) => ev.preventDefault()}
              onClick={() => pick(e)}
            >
              {e ? "关联" : "保存时新建"}
              {label}「{e?.name ?? value.trim()}」
              {e &&
                [e.organizationName, e.ref.id]
                  .filter(Boolean)
                  .map((part) => " · " + part)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

type Row<T> = { id: string; stored: boolean; data: T };
function rows<T>(items: T[] | null, first?: T): Row<T>[] {
  if (!items?.length && first)
    return [{ id: "initial", stored: false, data: first }];
  return (items ?? []).map((data, i) => ({
    id: "saved" + i,
    stored: true,
    data,
  }));
}
function Lines<T>({
  group,
  items,
  change,
  blank,
  children,
  issue,
}: {
  group: Group;
  items: Row<T>[];
  change: (items: Row<T>[]) => void;
  blank: T;
  children: (value: T, patch: (v: Partial<T>) => void) => ReactNode;
  issue?: Issue;
}) {
  const seq = useRef(0);
  const focusNew = useRef("");
  useLayoutEffect(() => {
    if (!focusNew.current) return;
    document
      .getElementById(focusNew.current)
      ?.querySelector<HTMLElement>("input,select")
      ?.focus();
    focusNew.current = "";
  }, [items]);
  const title = labels[group];
  const add = (
    <button
      type="button"
      className="pf-action"
      onClick={() => {
        const id = "added" + ++seq.current;
        change([...items, { id, data: blank, stored: false }]);
        focusNew.current = group + id;
      }}
    >
      + 添加{title}
    </button>
  );
  return (
    <section className="pf-lines">
      <div className="pf-pair">
        <h3>{groups[group]}</h3>
        {!items.length && add}
      </div>
      {items.map(({ id, data }, i) => (
        <div key={id} id={group + id} className="pf-line">
          <div className="pf-pair">
            <small>
              {title} {i + 1}
            </small>
            <button
              type="button"
              className="pf-action pf-danger"
              aria-label={"移除" + title + " " + (i + 1)}
              onClick={() => change(items.filter((row) => row.id !== id))}
            >
              × 移除
            </button>
          </div>
          <div className="pf-fields">
            {children(data, (v) =>
              change(
                items.map((r) =>
                  r.id === id ? { ...r, data: { ...data, ...v } } : r,
                ),
              ),
            )}
          </div>
          {issue?.row === group + id && (
            <span role="alert" className="cd-field-error">
              {issue.message}
            </span>
          )}
        </div>
      ))}
      {!!items.length && add}
    </section>
  );
}
type Issue = { row: string; message: string };
function text(
  label: string,
  value: string,
  update: (s: string) => void,
  placeholder = "",
  wide = false,
) {
  return (
    <label className={wide ? "pf-wide" : ""}>
      {label}
      <input
        aria-label={label}
        className="cd-recessed-input"
        value={value}
        placeholder={placeholder}
        onChange={(e) => update(e.target.value)}
      />
    </label>
  );
}
function populated<T extends object>(row: Row<T>, blank: T) {
  return (
    row.stored ||
    Object.entries(row.data).some(([key, value]) =>
      typeof value === "string"
        ? value.trim() !== blank[key as keyof T]
        : value !== blank[key as keyof T],
    )
  );
}
export interface EditSession {
  dirty: boolean;
  saving: boolean;
}
export function ProfileEditor({
  mode,
  entity,
  defaults,
  entities,
  workspace,
  session,
  onSaved,
  onCancel,
  onConflict,
}: {
  mode: Mode;
  entity: Entity | null;
  defaults: Partial<EntityDraft>;
  entities: Entity[];
  workspace: WorkspaceClient;
  session: EditSession;
  onSaved: (entity: Entity) => void;
  onCancel: () => void;
  onConflict: () => void;
}) {
  const creating = mode === "new";
  const [base] = useState(() =>
    creating ? { ...initial, ...defaults } : entity!,
  );
  const [draft, setDraft] = useState(base);
  const [jobs, setJobs] = useState(() =>
    rows(base.affiliations, mode === "affiliations" ? job : undefined),
  );
  const [contacts, setContacts] = useState(() =>
    rows(base.contacts, mode === "contacts" ? contact : undefined),
  );
  const [aliases, setAliases] = useState(() =>
    rows(
      base.aliases?.filter((a) => a.scope !== "former_name") ?? [],
      mode === "aliases" ? alias : undefined,
    ),
  );
  const [attributes, setAttributes] = useState(() =>
    rows(base.attributes, mode === "attributes" ? attribute : undefined),
  );
  const [tag, setTag] = useState("");
  const [issue, setIssue] = useState<Issue>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const orgs = entities.filter((e) => e.kind === "organization");
  const tags = [
    ...new Set([...(draft.tags ?? []), tag.trim()].filter(Boolean)),
  ];
  const snapshot = JSON.stringify([
    draft.name,
    draft.kind,
    draft.tags,
    draft.bio,
    draft.organizationId,
    draft.organizationName,
    tag.trim(),
    jobs,
    contacts,
    aliases,
    attributes,
  ]);
  const [original] = useState(snapshot);
  useLayoutEffect(() => {
    session.dirty = snapshot !== original;
    setIssue(undefined);
  }, [session, snapshot, original]);
  function update(patch: Partial<EntityDraft>) {
    setDraft({ ...draft, ...patch });
  }
  function addTag() {
    update({ tags });
    setTag("");
  }
  function invalid(row: string, message: string, selector = "input") {
    setIssue({ row, message });
    const field = document.querySelector<HTMLElement>(
      "#" + row + " " + selector,
    );
    field?.closest("details")?.setAttribute("open", "");
    field?.focus();
  }
  async function save() {
    if (session.saving || !draft.name.trim() || conflict) return;
    const affiliations =
      draft.kind === "person" ? jobs.filter((r) => populated(r, job)) : [];
    const numbers = contacts.filter((r) => populated(r, contact));
    const names = aliases.filter((r) => populated(r, alias));
    const props = attributes.filter((r) => populated(r, attribute));
    for (const { data: a, id } of affiliations) {
      if (!a.organizationName.trim())
        return invalid("affiliations" + id, "填写所属组织，或移除这条任职。");
      if (
        a.validFrom &&
        a.validTo &&
        Date.parse(a.validTo) <= Date.parse(a.validFrom)
      )
        return invalid(
          "affiliations" + id,
          "结束日期必须晚于开始日期。",
          'input[aria-label="结束日期"]',
        );
    }
    for (const r of numbers)
      if (!r.data.value.trim())
        return invalid("contacts" + r.id, "请填写联系方式或移除此行。");
    for (const r of names)
      if (!r.data.text.trim() || r.data.scope === "former_name")
        return invalid("aliases" + r.id, "请填写别名，曾用名由系统维护。");
    for (const r of props)
      if (!r.data.key.trim() || !r.data.value.trim())
        return invalid(
          "attributes" + r.id,
          "请填写属性名与属性值。",
          r.data.key.trim() ? 'input[aria-label="属性值"]' : "input",
        );
    session.saving = true;
    setSaving(true);
    setError("");
    const editing = (key: Mode) => creating || mode === key;
    try {
      const saved = await workspace.saveEntity({
        ref: base.ref,
        name: draft.name.trim(),
        kind: draft.kind,
        bio: draft.bio,
        organizationId: draft.kind === "team" ? draft.organizationId : "",
        organizationName:
          draft.kind === "team" ? draft.organizationName.trim() : "",
        tags: editing("basic") ? tags : null,
        affiliations: editing("affiliations")
          ? affiliations.map((r) => r.data)
          : null,
        contacts: editing("contacts") ? numbers.map((r) => r.data) : null,
        aliases: editing("aliases") ? names.map((r) => r.data) : null,
        attributes: editing("attributes") ? props.map((r) => r.data) : null,
      });
      session.dirty = false;
      onSaved(saved);
    } catch (err) {
      const msg = errorMessage(err);
      if (msg.includes("revision_conflict")) {
        setConflict(true);
        onConflict();
        setError("档案已更新，请取消后核对最新资料再编辑。");
      } else
        setError(
          /ambiguous/.test(msg) ? "存在同名档案，请从候选中选择对应 ID。" : msg,
        );
    } finally {
      session.saving = false;
      setSaving(false);
    }
  }
  return (
    <form
      className="pf-editor"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && e.nativeEvent.isComposing) e.preventDefault();
      }}
    >
      <fieldset className={creating ? "" : "pf-inline"} disabled={saving}>
        <div className="pf-pair pf-head">
          <h2>
            {creating
              ? "新建" +
                (draft.kind === "team" ? "部门" : labelEntityKind(draft.kind))
              : titles[mode]}
          </h2>
          <div className="cd-actions">
            <button className="pf-action" type="button" onClick={onCancel}>
              取消
            </button>
            <button
              className="cd-btn cd-btn--sm cd-btn--primary"
              disabled={!draft.name.trim() || conflict}
            >
              {creating
                ? saving
                  ? "创建中…"
                  : "创建"
                : saving
                  ? "保存中…"
                  : "保存"}
            </button>
          </div>
          {error && (
            <span className="cd-field-error" role="alert">
              {error}
            </span>
          )}
        </div>
        {(creating || mode === "name") && (
          <div>
            <div className="pf-fields">
              <label>
                名称
                <input
                  autoFocus
                  className="cd-recessed-input"
                  placeholder="林知夏"
                  value={draft.name}
                  onChange={(e) => update({ name: e.target.value })}
                />
              </label>
              {creating && (
                <label>
                  类型
                  <select
                    aria-label="类型"
                    className="cd-select"
                    value={draft.kind}
                    onChange={(e) => {
                      if (jobs.length) {
                        setError("请先移除任职，再切换类型。");
                        return;
                      }
                      setError("");
                      update({ kind: e.target.value });
                    }}
                  >
                    {kinds.map((k) => (
                      <option key={k} value={k}>
                        {labelEntityKind(k)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            {creating && <small>只需填写名称即可创建。</small>}
          </div>
        )}
        {(creating || mode === "basic") && (
          <div className="pf-basic">
            {draft.kind === "team" && (
              <LinkField
                label="所属组织"
                entities={orgs}
                value={draft.organizationName}
                onChange={(organizationName, e) =>
                  update({ organizationName, organizationId: e?.ref.id ?? "" })
                }
              />
            )}
            <label>
              简介 / 备注
              <textarea
                className="cd-recessed-input"
                placeholder="工作职责、协作偏好或会前提醒"
                rows={2}
                value={draft.bio}
                onChange={(e) => update({ bio: e.target.value })}
              />
            </label>
            <div className="pf-tags">
              <label htmlFor="profile-tag">标签</label>
              <div className="pf-flex">
                {draft.tags?.map((t) => (
                  <button
                    key={t}
                    type="button"
                    className="pf-chip"
                    aria-label={"移除标签" + t}
                    onClick={() =>
                      update({ tags: draft.tags!.filter((v) => v !== t) })
                    }
                  >
                    {t} ×
                  </button>
                ))}
                <input
                  id="profile-tag"
                  className="cd-recessed-input"
                  placeholder="输入标签后按回车"
                  value={tag}
                  onChange={(e) => setTag(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      addTag();
                    }
                  }}
                />
                <button type="button" className="pf-action" onClick={addTag}>
                  添加
                </button>
              </div>
            </div>
          </div>
        )}
        {draft.kind === "person" && (creating || mode === "affiliations") && (
          <Lines
            group="affiliations"
            blank={job}
            items={jobs}
            change={setJobs}
            issue={issue}
          >
            {(a, patch) => (
              <>
                <LinkField
                  label="组织"
                  entities={orgs}
                  value={a.organizationName}
                  onChange={(organizationName, e) =>
                    patch({
                      organizationName,
                      organizationId: e?.ref.id ?? "",
                      departmentId: "",
                    })
                  }
                />
                <LinkField
                  label="部门"
                  entities={entities.filter(
                    (e) =>
                      e.kind === "team" &&
                      e.organizationId &&
                      (a.organizationId
                        ? e.organizationId === a.organizationId
                        : !a.organizationName.trim() ||
                          a.organizationName.trim().toLowerCase() ===
                            e.organizationName.toLowerCase()),
                  )}
                  value={a.departmentName}
                  onChange={(departmentName, e) =>
                    patch({
                      departmentName,
                      departmentId: e?.ref.id ?? "",
                      ...(e
                        ? {
                            organizationId: e.organizationId,
                            organizationName: e.organizationName,
                          }
                        : {}),
                    })
                  }
                />
                {text("职位", a.title, (title) => patch({ title }), "技术顾问")}
                <label>
                  任职状态
                  <select
                    aria-label="任职状态"
                    className="cd-select"
                    value={a.isCurrent ? "现任" : "曾任"}
                    onChange={(e) =>
                      patch({ isCurrent: e.target.value === "现任" })
                    }
                  >
                    <option>现任</option>
                    <option>曾任</option>
                  </select>
                </label>
                <details
                  className="pf-wide"
                  open={!!(a.validFrom || a.validTo || a.note)}
                >
                  <summary>任职时间与备注</summary>
                  <div className="pf-fields">
                    {(["validFrom", "validTo"] as const).map((key, i) => {
                      const label = i ? "结束日期" : "开始日期";
                      return (
                        <label key={key}>
                          {label}
                          <input
                            aria-label={label}
                            type="date"
                            className="cd-recessed-input"
                            value={a[key].slice(0, 10)}
                            onChange={(e) =>
                              patch({
                                [key]: e.target.value
                                  ? e.target.value + "T00:00:00Z"
                                  : "",
                              })
                            }
                          />
                        </label>
                      );
                    })}
                    {text(
                      "任职备注",
                      a.note,
                      (note) => patch({ note }),
                      "每月参加评审",
                      true,
                    )}
                  </div>
                </details>
              </>
            )}
          </Lines>
        )}
        {(creating || mode === "contacts") && (
          <Lines
            group="contacts"
            items={contacts}
            blank={contact}
            change={setContacts}
            issue={issue}
          >
            {(a, patch) => (
              <>
                <label>
                  联系类型
                  <select
                    aria-label="联系类型"
                    className="cd-select"
                    value={a.kind}
                    onChange={(e) => patch({ kind: e.target.value })}
                  >
                    {Object.entries(methods).map(([key, label]) => (
                      <option key={key} value={key}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                {text(
                  "联系方式",
                  a.value,
                  (value) => patch({ value }),
                  "号码、账号或链接",
                )}
                {text(
                  "联系标签",
                  a.label,
                  (label) => patch({ label }),
                  "工作、私人或备用",
                )}
                <label className="pf-check">
                  <input
                    type="checkbox"
                    checked={a.isPrimary}
                    onChange={(e) => patch({ isPrimary: e.target.checked })}
                  />
                  设为常用
                </label>
              </>
            )}
          </Lines>
        )}
        {(creating || mode === "aliases") && (
          <Lines
            group="aliases"
            items={aliases}
            blank={alias}
            change={setAliases}
            issue={issue}
          >
            {(a, patch) => (
              <>
                {text("别名", a.text, (text) => patch({ text }), "林工")}
                {text(
                  "称谓类型",
                  a.scope,
                  (scope) => patch({ scope }),
                  "英文名、花名或简称",
                )}
                {text(
                  "来源备注",
                  a.source,
                  (source) => patch({ source }),
                  "邮件签名",
                  true,
                )}
              </>
            )}
          </Lines>
        )}
        {(creating || mode === "attributes") && (
          <Lines
            group="attributes"
            items={attributes}
            blank={attribute}
            change={setAttributes}
            issue={issue}
          >
            {(a, patch) => (
              <>
                {text("属性名", a.key, (key) => patch({ key }), "常驻城市")}
                {text("属性值", a.value, (value) => patch({ value }), "杭州")}
                {text(
                  "属性备注",
                  a.note,
                  (note) => patch({ note }),
                  "总部",
                  true,
                )}
              </>
            )}
          </Lines>
        )}
      </fieldset>
    </form>
  );
}
