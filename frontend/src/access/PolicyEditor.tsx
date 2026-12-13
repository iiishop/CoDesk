import { Roster, People } from "./Roster";
import { useState, useRef, useLayoutEffect } from "react";
import type { Scope } from "../../bindings/github.com/iiishop/CoDesk/internal/access/models";
import type { AccessDraft } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { ProjectMembers, projectEdit } from "./ProjectMembers";
import { Choices } from "./Choices";
import {
  type EditorProps,
  refKey,
  selectorKey,
  checkedPreview,
  aiText,
} from "./catalog";
import { useOperation } from "./useOperation";

function blank(): Scope {
  return { id: crypto.randomUUID(), name: "", include: [], exclude: [] };
}

export function PolicyEditor({
  api,
  data,
  close,
  fail,
  applying,
  onEdit,
  savedProject,
  reload,
  focusId,
}: EditorProps) {
  const { busy, run, cancel } = useOperation();
  const [mode, setMode] = useState(
    savedProject ? "projects" : focusId ? "single" : "manual",
  );
  const [scope, setScope] = useState(blank);
  const [selected, select] = useState<string[]>([]);
  const [ai, setAI] = useState("keep");
  const [description, describe] = useState("");
  const [unresolved, resolve] = useState<string[]>([]);
  const [suggested, suggest] = useState(false);
  const [modelKeys, setModelKeys] = useState<string[]>([]);
  const [fromModel, setFromModel] = useState(false);
  const modelItems = data.items.filter((i) => i.selectable);
  const [remove, setRemove] = useState(false);
  const [itemKey, setItemKey] = useState(
    data.items.find((i) => i.ref.id === focusId && !i.ref.part)?.key ?? "",
  );
  const [single, setSingle] = useState(
    () =>
      data.bindings.get(itemKey) ??
      (itemKey
        ? {
            ref: data.items.find((i) => i.key === itemKey)!.ref,
            scopes: [],
            override: null,
            ai: "deny",
            models: [],
          }
        : undefined),
  );
  const [preview, setPreview] = useState<ReturnType<typeof checkedPreview>>();
  const [error, setError] = useState("");
  const noMemberChange = "请先增减项目成员。";
  const issue = useRef<HTMLParagraphElement>(null);
  const name = useRef<HTMLInputElement>(null);
  const projectMode = mode === "projects";
  const firstProject = data.identitiesList.find(
    (i) => i.selector.kind === "project",
  )?.selector.id;
  function memberIds(id: string) {
    return [
      ...new Set(
        data.draft.projects
          ?.filter((m) => m.project === id)
          .map((m) => m.person),
      ),
    ];
  }
  const [project, setProject] = useState(savedProject ?? "");
  const [members, setMembers] = useState(() => memberIds(project));
  function chooseProject(id: string) {
    setProject(id);
    setMembers(memberIds(id));
    setError("");
  }
  const singleMode = mode === "single";
  const scopes = data.draft.scopes ?? [];
  const existing = scopes.some((s) => s.id === scope.id);
  const options = data.identitiesList.filter(
    (i) => i.selector.kind !== "role" || i.memberIds?.length,
  );
  function selectedIdentities(field: "include" | "exclude") {
    const keys = new Set(scope[field]?.map(selectorKey));
    return options.filter((o) => keys.has(o.key));
  }
  const exclusions = selectedIdentities("exclude");
  const editing = mode !== "agent" || suggested;
  useLayoutEffect(() => {
    if (error)
      (error.startsWith("填写") ? name.current : issue.current)?.focus();
  }, [error]);
  function chooseScope(s: Scope) {
    setScope(s);
    select(
      [...data.bindings]
        .filter(([, b]) => b.scopes?.includes(s.id))
        .map(([k]) => k),
    );
    setAI("keep");
    resolve([]);
    setError("");
    suggest(false);
  }
  function pick(key: string) {
    setItemKey(key);
    const item = data.items.find((i) => i.key === key);
    setSingle(
      item
        ? (data.bindings.get(key) ?? {
            ref: item.ref,
            scopes: [],
            override: null,
            ai: "deny",
            models: [],
          })
        : undefined,
    );
    setAI("keep");
    setError("");
  }
  function changeMode(next: string) {
    onEdit();
    setMode(next);
    if (next === "projects") chooseProject(firstProject ?? "");
    chooseScope(blank());
    pick(itemKey);
    setRemove(false);
  }
  function propose(useModel = false) {
    void run(
      "正在整理建议…",
      () =>
        useModel
          ? api.SuggestScopeFrom({
              version: data.draft.version,
              channel: data.channel,
              confirmed: true,
              audience: [],
              refs: modelItems
                .filter((i) => modelKeys.includes(i.key))
                .map((i) => i.ref),
            })
          : api.SuggestScope(description.trim()),
      (result) => {
        if (
          !result.scope ||
          result.refs?.some((r) => !data.labels.has(refKey(r)))
        )
          return fail();
        setScope({ ...result.scope, id: crypto.randomUUID() });
        select((result.refs ?? []).map(refKey));
        resolve(result.unresolved ?? []);
        setFromModel(useModel);
        suggest(true);
        setError("");
      },
      fail,
    );
  }
  function build(): AccessDraft {
    const next = new Map(data.bindings);
    const policy =
      ai === "keep"
        ? {}
        : { ai, models: ai === "models" ? [data.channel] : [] };
    if (projectMode) {
      if (remove) for (const k of data.retired) next.delete(k);
      const { projects } = projectEdit(data, project, members);
      return {
        ...data.draft,
        projects,
        bindings: remove ? [...next.values()] : data.draft.bindings,
      };
    }
    if (singleMode && single) {
      next.set(itemKey, { ...single, ...policy });
    } else {
      for (const { key, ref } of data.items) {
        const prior = next.get(key);
        const ids = prior?.scopes ?? [];
        if (selected.includes(key)) {
          next.set(key, {
            ref,
            override: null,
            ai: "deny",
            models: [],
            ...prior,
            scopes: [...new Set([...ids, scope.id])],
            ...policy,
          });
        } else if (ids.includes(scope.id) && prior) {
          next.set(key, {
            ...prior,
            scopes: ids.filter((id) => id !== scope.id),
          });
        }
      }
    }
    if (remove) for (const k of data.retired) next.delete(k);
    return {
      ...data.draft,
      bindings: [...next.values()],
      scopes: singleMode
        ? scopes
        : [...scopes.filter((s) => s.id !== scope.id), scope],
    };
  }
  const unknown = [...(scope.include ?? []), ...(scope.exclude ?? [])].filter(
    (s) => !options.some((o) => o.key === selectorKey(s)),
  );
  function review() {
    onEdit();
    setError("");
    if (projectMode) {
      const { added, removed } = projectEdit(data, project, members);
      if (!project || (!added.length && !removed.length))
        return setError(noMemberChange);
    } else {
      if (!singleMode && !scope.name.trim()) {
        setError("填写范围名称后再预览");
        name.current?.focus();
        return;
      }
      if (!singleMode && (unresolved.length || unknown.length))
        return setError("请先核对或移除待确认项。");
      if (singleMode ? !single : !selected.length && !existing)
        return setError("至少选择一条内容。");
    }
    if (data.retired.length && !remove) return setError("请先核对旧修订绑定。");
    const draft = build();
    void run(
      "正在核对权限…",
      async () => checkedPreview(data, draft, await api.PreviewAccess(draft)),
      setPreview,
      fail,
    );
  }
  const aiControl = (
    <label>
      AI 处理许可
      <select value={ai} onChange={(e) => setAI(e.target.value)}>
        <option value="keep">
          {singleMode && single
            ? aiText(data, single)
            : "新绑定禁止 AI，已有绑定保持原样"}
        </option>
        <option value="deny">禁止 AI</option>
        <option value="local">仅本地</option>
        {data.channel && (
          <option value="models">仅指定模型 · {data.model}</option>
        )}
      </select>
    </label>
  );
  function identities(field: "include" | "exclude", title: string) {
    return (
      <Choices
        title={title}
        options={options}
        values={(scope[field] ?? []).map(selectorKey)}
        onChange={(keys) =>
          setScope({
            ...scope,
            [field]: options
              .filter((o) => keys.includes(o.key))
              .map((o) => o.selector),
          })
        }
      />
    );
  }
  const history = mode === "history";
  const projectPanel = (
    <ProjectMembers
      data={data}
      project={project}
      selected={members}
      choose={chooseProject}
      select={(next) => {
        setMembers(next);
        if (error === noMemberChange) setError("");
      }}
      reviewing={!!preview}
    />
  );
  const title = projectMode
    ? "管理项目成员"
    : singleMode
      ? "只调整这条内容"
      : history
        ? "批量调整历史资料"
        : "设置知悉范围";
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (suggested && !preview) name.current?.focus();
    else heading.current?.focus();
  }, [preview, mode, suggested]);
  return (
    <section
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        if (busy) {
          if (!preview) cancel();
        } else if (preview) setPreview(undefined);
        else close();
      }}
    >
      <header>
        <h2 tabIndex={-1} ref={heading}>
          {preview ? "预览授权变化" : title}
        </h2>
        <small className="access-pill">
          {preview ? "待确认" : projectMode ? "本人确认" : "默认仅本人"}
        </small>
      </header>
      {preview ? (
        <div className="access-review">
          {singleMode && single && (
            <div className="access-note">
              {data.labels.get(itemKey)} ·{" "}
              {single.override === null
                ? "沿用范围交集"
                : single.override.length
                  ? "仅此项固定名单"
                  : "仅本人"}
              {!!single.override?.length && (
                <People title="固定名单" data={data} ids={single.override} />
              )}
              <small>
                {scopes
                  .filter((s) => single.scopes?.includes(s.id))
                  .map((s) => s.name)
                  .join("、")}
              </small>
            </div>
          )}
          {projectMode && projectPanel}
          {!singleMode && !projectMode && (
            <div className="access-note">
              <strong>{scope.name}</strong>
              {(["include", "exclude"] as const).map((field) => {
                const title = field === "include" ? "纳入" : "排除";
                const entries = selectedIdentities(field);
                return (
                  <small key={field}>
                    {title} ·{" "}
                    {entries.length ? (
                      <Roster title={title} entries={entries} />
                    ) : (
                      "无"
                    )}
                  </small>
                );
              })}
            </div>
          )}
          {preview.rows.length > 0 && (
            <p>
              以下名单已计入父级、来源和其他范围限制。AI
              处理许可仍受上级与来源约束。
            </p>
          )}
          {preview.rows.map((r) => (
            <div key={r.key} className="access-diff">
              <strong>
                {r.label}
                <small>{data.details.get(r.key)}</small>
                {r.inherited && <small>继承变化</small>}
                {history &&
                  !r.changed &&
                  !selected.includes(r.key) &&
                  data.labels.has(r.key) && <small>保持原样</small>}
              </strong>
              <div>
                <small>当前</small>
                <People data={data} title="当前知悉人员" ids={r.before} owner />
                <small>{r.previousAI}</small>
              </div>
              <div>
                <small>确认后</small>
                <People
                  data={data}
                  title="确认后知悉人员"
                  ids={r.after}
                  owner
                />
                <small>{r.nextAI}</small>
              </div>
            </div>
          ))}
          <footer>
            <small>已导出的副本可能无法追回。</small>
            <button disabled={!!busy} onClick={() => setPreview(undefined)}>
              返回修改
            </button>
            <button
              className="primary"
              disabled={!!busy}
              onClick={() =>
                void run(
                  "正在应用…",
                  () => {
                    applying();
                    return api.ConfirmAccess(preview.token);
                  },
                  () => reload(projectMode ? project : undefined),
                  () => fail("无法确认调整结果，请重新核对当前权限。"),
                )
              }
            >
              确认应用
            </button>
          </footer>
        </div>
      ) : (
        <fieldset
          disabled={!!busy}
          onChange={(event) => {
            const target = event.target;
            if (target instanceof HTMLInputElement && target.type === "search")
              return;
            onEdit();
          }}
        >
          <div className="access-actions">
            {Object.entries({
              agent: "Personal Agent",
              manual: "手动设置",
              history: "历史资料",
              single: "单项例外",
              ...(firstProject ? { projects: "项目成员" } : {}),
            }).map(([id, text]) => (
              <button
                key={id}
                aria-pressed={mode === id}
                onClick={() => {
                  if (id !== mode) changeMode(id);
                }}
              >
                {text}
              </button>
            ))}
          </div>
          {mode === "agent" &&
            (suggested ? (
              <div className="access-note access-instruction">
                <div>
                  {fromModel ? "模型建议 · " + data.model : description}
                  <small>
                    {fromModel
                      ? "依据获准处理的所选资料。"
                      : "按本次指令在本地整理。"}
                    请逐项核对建议。
                  </small>
                </div>
                <button onClick={() => chooseScope(blank())}>修改指令</button>
              </div>
            ) : (
              <>
                <label>
                  描述范围
                  <textarea
                    autoComplete="off"
                    name="instruction"
                    placeholder="例如，把发布安排开放给现任 CTO…"
                    value={description}
                    onChange={(e) => describe(e.target.value)}
                  />
                </label>
                <small>仅在本地解析指令，不会自动授权。</small>
                <button
                  className="primary"
                  disabled={!description.trim()}
                  onClick={() => propose()}
                >
                  生成范围草稿
                </button>
                <details>
                  <summary>根据参考资料获取模型建议</summary>
                  {data.channel ? (
                    <>
                      <Choices
                        title="建议取材"
                        options={modelItems}
                        values={modelKeys}
                        onChange={setModelKeys}
                      />
                      <p className="access-note">
                        确认后，仅将获准的所选片段交给 {data.model}
                        ，不附带上方指令或人员目录。
                      </p>
                      <button
                        className="primary"
                        disabled={!modelKeys.length}
                        onClick={() => propose(true)}
                      >
                        确认并获取建议
                      </button>
                    </>
                  ) : (
                    <small>暂无可用处理端，请核对模型设置。</small>
                  )}
                </details>
              </>
            ))}
          {editing && (
            <>
              {history && (
                <p>
                  保留原件和关联。未选资料不改绑定，生效名单可能随父级变化。
                </p>
              )}
              {projectMode ? (
                projectPanel
              ) : singleMode ? (
                <>
                  <label>
                    选择内容
                    <select
                      value={itemKey}
                      onChange={(e) => pick(e.target.value)}
                    >
                      <option value="">请选择</option>
                      {data.items.map((i) => (
                        <option key={i.key} value={i.key}>
                          {i.label} · {i.detail}
                        </option>
                      ))}
                    </select>
                  </label>
                  {single && (
                    <small translate="no">
                      {data.labels.get(itemKey)} · {data.details.get(itemKey)}
                    </small>
                  )}
                  {single && (
                    <div className="access-grid">
                      <Choices
                        title="适用范围 · 默认取交集"
                        options={scopes.map((s) => ({
                          key: s.id,
                          label: s.name,
                        }))}
                        values={single.scopes ?? []}
                        onChange={(scopes) => setSingle({ ...single, scopes })}
                      />
                      <div>
                        <label>
                          单项知悉人
                          <select
                            value={
                              single.override === null ? "inherit" : "fixed"
                            }
                            onChange={(e) =>
                              setSingle({
                                ...single,
                                override:
                                  e.target.value === "inherit" ? null : [],
                              })
                            }
                          >
                            <option value="inherit">沿用交集</option>
                            <option value="fixed">固定名单，留空仅本人</option>
                          </select>
                        </label>
                        {single.override !== null && (
                          <Choices
                            title="固定人员"
                            options={data.people}
                            values={single.override}
                            onChange={(override) =>
                              setSingle({ ...single, override })
                            }
                          />
                        )}
                        <small>
                          只修改这一项的设置。下级内容的生效名单也可能变化，请在预览中核对。不能突破父级或来源限制。段落重排后需重新核对。
                        </small>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <>
                  {mode === "manual" && scopes.length > 0 && (
                    <label>
                      编辑范围
                      <select
                        value={existing ? scope.id : ""}
                        onChange={(e) =>
                          chooseScope(
                            scopes.find((s) => s.id === e.target.value) ??
                              blank(),
                          )
                        }
                      >
                        <option value="">新建范围</option>
                        {scopes.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {(unresolved.length > 0 || unknown.length > 0) && (
                    <div className="access-note">
                      待确认，请移除后手动选择准确身份或资料。
                      {[...new Set(unresolved)].map((u) => (
                        <button
                          key={u}
                          onClick={() =>
                            resolve(unresolved.filter((x) => x !== u))
                          }
                        >
                          移除建议 · {u}
                        </button>
                      ))}
                      {unknown.length > 0 && (
                        <button
                          onClick={() =>
                            setScope({
                              ...scope,
                              include:
                                scope.include?.filter(
                                  (s) => !unknown.includes(s),
                                ) ?? [],
                              exclude:
                                scope.exclude?.filter(
                                  (s) => !unknown.includes(s),
                                ) ?? [],
                            })
                          }
                        >
                          移除无法核对的身份
                        </button>
                      )}
                    </div>
                  )}
                  <div className="access-grid">
                    <label>
                      范围名称
                      <input
                        name="scope"
                        ref={name}
                        autoComplete="off"
                        value={scope.name}
                        onChange={(e) =>
                          setScope({ ...scope, name: e.target.value })
                        }
                      />
                    </label>
                    <label>
                      用途说明 · 选填
                      <input
                        name="description"
                        autoComplete="off"
                        value={scope.description ?? ""}
                        onChange={(e) =>
                          setScope({ ...scope, description: e.target.value })
                        }
                      />
                    </label>
                    <div>
                      {identities("include", "知悉人员")}
                      <details>
                        <summary>
                          排除人员
                          {!!exclusions.length && (
                            <Roster
                              title="已排除"
                              entries={exclusions.map(({ key, label }) => ({
                                key,
                                label,
                              }))}
                            />
                          )}
                        </summary>
                        {identities("exclude", "排除名单")}
                      </details>
                    </div>
                    <div>
                      <Choices
                        title="适用内容"
                        options={data.items}
                        values={selected}
                        onChange={select}
                        unchecked={history ? "不改绑定" : "排除"}
                      />
                      <small>
                        多个范围取交集，已设固定名单的内容保留单项例外。
                      </small>
                      {aiControl}
                    </div>
                  </div>
                </>
              )}
              {singleMode && aiControl}
              {data.retired.length > 0 && (
                <label className="access-row">
                  <input
                    type="checkbox"
                    checked={remove}
                    onChange={(e) => setRemove(e.target.checked)}
                  />
                  一并预览移除目录外的旧修订绑定，交由系统核对
                </label>
              )}
              {error && (
                <p role="alert" tabIndex={-1} ref={issue}>
                  {error}
                </p>
              )}
              <footer>
                <small>仅预览，确认后才会生效。</small>
                <button onClick={close}>放弃草稿</button>
                <button className="primary" onClick={review}>
                  预览授权变化
                </button>
              </footer>
            </>
          )}
        </fieldset>
      )}
      {busy && <p role="status">{busy}</p>}
    </section>
  );
}
