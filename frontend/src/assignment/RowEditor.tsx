import { useId, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  arrange,
  identity,
  type Entity,
  kinds,
  roles,
  validate,
  type Row,
  type Props,
  type AssignmentRole,
  type AssignmentWait,
} from "./model";

function blank(role: string): AssignmentRole {
  return { role, name: "", entity: null, candidates: [] };
}
function Person({
  person,
  entities,
  change,
  errorId,
}: {
  errorId?: string;
  person: AssignmentRole;
  entities: Entity[];
  change: (next: AssignmentRole) => void;
}) {
  const value =
    person.entity?.id ??
    (person.name === "我" ? "self" : person.name ? "unknown" : "");
  const options = entities.filter(
    (e) => !e.redirectTo && e.kind !== "topic" && e.name !== "我",
  );
  return (
    <select
      aria-label={roles[person.role]}
      aria-invalid={errorId ? true : undefined}
      aria-describedby={errorId}
      value={value}
      onChange={(event) => {
        const id = event.target.value;
        const entity = options.find((e) => e.ref.id === id);
        change({
          ...person,
          name: entity?.name ?? (id === "self" ? "我" : ""),
          entity: entity?.ref ?? null,
        });
      }}
    >
      <option value="">待确认</option>
      <option value="self">我</option>
      {value === "unknown" && (
        <option value="unknown">{person.name} · 待确认</option>
      )}
      {person.entity && !options.some((e) => e.ref.id === value) && (
        <option value={value}>{person.name} · 待核对</option>
      )}
      {options.map((e) => (
        <option key={e.ref.id} value={e.ref.id}>
          {identity(e)}
          {options.some(
            (other) => other !== e && identity(other) === identity(e),
          )
            ? " · " + e.ref.id
            : ""}
          {person.candidates?.some((c) => c.id === e.ref.id)
            ? " · 同名候选"
            : ""}
        </option>
      ))}
    </select>
  );
}
export function RowEditor({
  row,
  rows,
  workspace,
  adjust,
  save,
  close,
  busy,
  zone,
}: {
  row: Row;
  rows: Row[];
  workspace: Props["workspace"];
  adjust: boolean;
  save: (rows: Row[]) => void;
  close: () => void;
  busy: boolean;
  zone: string;
}) {
  const [draft, set] = useState(row),
    [position, move] = useState(""),
    [error, warn] = useState("");
  const [adding, add] = useState("");
  const [entities, load] = useState<Entity[]>([]);
  const fieldPrefix = useId();
  const [attempt, validateWaits] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useLayoutEffect(() => {
    if (attempt)
      dialog.current
        ?.querySelector<HTMLElement>('[aria-invalid="true"]')
        ?.focus();
  }, [attempt]);
  useEffect(() => {
    if (adjust || row.kind === "check") return;
    let active = true;
    workspace
      .listEntities("")
      .then((list) => {
        if (active) load(list);
      })
      .catch(() => {
        if (active) warn("档案暂不可用，未核实的身份不绑定。");
      });
    return () => {
      active = false;
    };
  }, [workspace, adjust, row.kind]);
  const update = (patch: Partial<Row>) => set({ ...draft, ...patch });
  const targets = rows.filter((r) => r.id !== row.id && r.kind !== "check");
  const members = draft.roles ?? [],
    waits = draft.waits ?? [];
  function editWait(index: number, patch: Partial<AssignmentWait>) {
    update({
      waits: waits.map((w, i) =>
        index === i ? { ...w, ...patch, promise: null, link: false } : w,
      ),
    });
  }
  function submit() {
    const next = arrange(
      rows,
      { ...draft, roles: members.filter((r) => r.name) },
      position,
    );
    const problem = validate(next);
    if (problem) return warn(problem);
    if (
      draft.kind !== "check" &&
      waits.some((w) => !w.person.name || !w.body.trim())
    )
      return validateWaits((n) => n + 1);
    save(next);
  }
  return createPortal(
    <dialog
      className="assignment as-dialog"
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <fieldset disabled={busy}>
          <h3>{adjust ? "调整归属和顺序" : "编辑事项"}</h3>
          <p>{row.quote}</p>
          {adjust ? (
            <>
              <label>
                类型
                <select
                  value={draft.kind}
                  onChange={(e) => update({ kind: e.target.value })}
                >
                  {Object.entries(kinds).map(([k, name]) => (
                    <option key={k} value={k}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              {draft.kind !== "work" && (
                <label>
                  上级事项
                  <select
                    value={draft.parent}
                    onChange={(e) => update({ parent: e.target.value })}
                  >
                    <option value="">选择上级</option>
                    {targets.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.title}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {draft.kind !== "check" && (
                <div>
                  前置事项
                  {targets.map((t) => (
                    <label key={t.id} className="as-inline">
                      <input
                        type="checkbox"
                        checked={draft.blockedBy?.includes(t.id) ?? false}
                        onChange={(e) =>
                          update({
                            blockedBy: e.target.checked
                              ? [...(draft.blockedBy ?? []), t.id]
                              : draft.blockedBy?.filter((id) => id !== t.id),
                          })
                        }
                      />
                      {t.title}
                    </label>
                  ))}
                </div>
              )}
              <label>
                同级位置
                <select value={position} onChange={(e) => move(e.target.value)}>
                  <option value="">保持原顺序</option>
                  <option value="first">移到最前</option>
                  <option value="last">移到最后</option>
                  <option value="up">上移一位</option>
                  <option value="down">下移一位</option>
                </select>
              </label>
              <p>
                上级决定归属，前置事项决定先后。
                {draft.kind === "check" &&
                  "转为清单将移除独立日期、交付物、角色、等待和前置关系。"}
              </p>
            </>
          ) : (
            <>
              <label>
                名称
                <input
                  required
                  value={draft.title}
                  onChange={(e) => update({ title: e.target.value })}
                />
              </label>
              {row.kind !== "check" && (
                <>
                  <div className="as-grid">
                    <label>
                      事项截止
                      <input
                        type="date"
                        value={draft.due}
                        onChange={(e) => update({ due: e.target.value })}
                      />
                    </label>
                    <label>
                      预期交付物
                      <input
                        value={draft.deliverable}
                        onChange={(e) =>
                          update({ deliverable: e.target.value })
                        }
                      />
                    </label>
                    {Object.entries(roles)
                      .filter(
                        ([role]) =>
                          role !== "waiting" ||
                          !waits.length ||
                          members.some((m) => m.role === "waiting"),
                      )
                      .map(([role, name]) => (
                        <div key={role}>
                          {name}
                          {members
                            .filter((m) => m.role === role)
                            .map((member) => (
                              <div
                                className="as-inline"
                                key={member.entity?.id || member.name}
                              >
                                <Person
                                  person={member}
                                  entities={entities}
                                  change={(p) =>
                                    update({
                                      roles: members
                                        .map((m) => (m === member ? p : m))
                                        .filter((m) => m.name),
                                    })
                                  }
                                />
                                <button
                                  type="button"
                                  aria-label={"移除" + name}
                                  onClick={() =>
                                    update({
                                      roles: members.filter(
                                        (m) => m !== member,
                                      ),
                                    })
                                  }
                                >
                                  −
                                </button>
                              </div>
                            ))}
                          {members.some((m) => m.role === role) &&
                          adding !== role ? (
                            <button type="button" onClick={() => add(role)}>
                              ＋ 添加{name}
                            </button>
                          ) : (
                            <Person
                              person={blank(role)}
                              entities={entities}
                              change={(p) => {
                                if (
                                  p.name &&
                                  !members.some(
                                    (m) =>
                                      m.role === role &&
                                      m.name === p.name &&
                                      m.entity?.id === p.entity?.id,
                                  )
                                )
                                  update({ roles: [...members, p] });
                                add("");
                              }}
                            />
                          )}
                        </div>
                      ))}
                  </div>
                  <p>角色可重合。同名未选时不关联档案，角色不授予权限。</p>
                  {waits.map((w, i) => {
                    const missingPerson =
                      attempt > 0 && !w.person.name
                        ? fieldPrefix + "-person-" + i
                        : undefined;
                    const missingBody =
                      attempt > 0 && !w.body.trim()
                        ? fieldPrefix + "-body-" + i
                        : undefined;
                    return (
                      <div className="as-source" key={w.quote + "-" + i}>
                        <label>
                          等待对象
                          <Person
                            entities={entities}
                            person={w.person}
                            errorId={missingPerson}
                            change={(person) => editWait(i, { person })}
                          />
                        </label>
                        {missingPerson && (
                          <p role="alert" id={missingPerson}>
                            请选择等待对象。
                          </p>
                        )}
                        <label>
                          等待内容
                          <input
                            value={w.body}
                            aria-invalid={missingBody ? true : undefined}
                            aria-describedby={missingBody}
                            onChange={(e) =>
                              editWait(i, { body: e.target.value })
                            }
                          />
                        </label>
                        {missingBody && (
                          <p role="alert" id={missingBody}>
                            请填写等待内容。
                          </p>
                        )}
                        <label>
                          预计回复
                          <input
                            type="date"
                            value={w.expected}
                            onChange={(e) =>
                              editWait(i, { expected: e.target.value })
                            }
                          />
                        </label>
                        {w.quote}
                        <button
                          type="button"
                          onClick={() =>
                            update({
                              waits: waits.filter((other) => other !== w),
                            })
                          }
                        >
                          移除等待
                        </button>
                      </div>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() =>
                      update({
                        waits: [
                          ...waits,
                          {
                            person: blank("waiting"),
                            body: "",
                            expected: "",
                            quote: row.quote,
                            status: "waiting",
                            promise: null,
                            link: false,
                          },
                        ],
                      })
                    }
                  >
                    添加等待
                  </button>
                  <p>日期按原消息所在时区 {zone} 计算。不确定时留空。</p>
                </>
              )}
            </>
          )}
          {error && <p role="alert">{error}</p>}
          <div className="as-actions">
            <button type="button" onClick={close}>
              取消
            </button>
            <button className="primary">保存到草稿</button>
          </div>
        </fieldset>
      </form>
    </dialog>,
    document.body,
  );
}
