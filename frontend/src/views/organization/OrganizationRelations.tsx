import { useEffect, useRef, useState } from "react";
import type {
  Entity,
  OrganizationRelation as Relation,
  OrganizationRelationDraft as Draft,
} from "../../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { WorkspaceClient } from "../../services/workspaceClient";

const presets = [
  ["子公司", "母公司"],
  ["分公司", "总公司"],
  ["被控股方", "控股方"],
  ["被投资方", "投资方"],
  ["合作伙伴", "合作伙伴"],
  ["供应商", "客户"],
].flatMap(([a, b]) =>
  a === b
    ? [[a, b]]
    : [
        [a, b],
        [b, a],
      ],
);
const actions: Record<string, string> = {
  created: "建立",
  edited: "编辑",
  redirected: "合并迁移",
  ended: "解除",
  merged_self: "合并消除自关联",
  merged_duplicate: "合并去重",
};
function perspective(r: Relation, id: string) {
  return r.source.id === id
    ? {
        other: r.target.id,
        name: r.targetName,
        forward: r.forward,
        reverse: r.reverse,
      }
    : {
        other: r.source.id,
        name: r.sourceName,
        forward: r.reverse,
        reverse: r.forward,
      };
}
type Edit = { row?: Relation; end?: boolean };
type Props = {
  current: Entity;
  entities: Entity[];
  workspace: WorkspaceClient;
  refresh: number;
  navigate: (id: string) => void;
};
export function OrganizationRelations({
  current,
  entities,
  workspace,
  refresh,
  navigate,
}: Props) {
  const id = current.ref.id;
  const [data, setData] = useState<{ rows: Relation[]; history: Relation[] }>();
  const [reload, setReload] = useState(0);
  const [error, setError] = useState("");
  const [edit, setEdit] = useState<Edit>();
  const history = useRef<HTMLDetailsElement>(null);
  const focusId = useRef("");
  const rows = useRef(new Map<string, HTMLButtonElement>());
  useEffect(() => {
    let active = true;
    Promise.all([
      workspace.listOrganizationRelations(id),
      workspace.organizationRelationHistory(id),
    ])
      .then(([rows, history]) => {
        if (active) {
          setData({ rows, history });
          setError("");
        }
      })
      .catch(() => {
        if (active) setError("读取关联组织失败");
      });
    return () => {
      active = false;
    };
  }, [id, workspace, reload, refresh, current.ref.revision]);
  useEffect(() => {
    if (focusId.current) {
      rows.current.get(focusId.current)?.focus();
      focusId.current = "";
    }
  }, [data]);
  async function go(target: string) {
    try {
      const org = await workspace.resolveEntity(target);
      if (org.kind !== "organization") throw Error();
      navigate(org.ref.id);
    } catch {
      setError("该组织已不可用");
    }
  }
  return (
    <section className="pf-wide pf-relations">
      <div className="pf-pair">
        <h3>关联组织</h3>
        <button className="pf-action" onClick={() => setEdit({})}>
          ＋ 添加关系
        </button>
      </div>
      {error && (
        <div role="alert">
          {error}{" "}
          <button className="pf-action" onClick={() => setReload((n) => n + 1)}>
            重试
          </button>
        </div>
      )}
      {!data && !error && <small>读取中…</small>}
      {data?.rows.length === 0 && <small>暂无关联组织</small>}
      {data?.rows.map((row) => {
        const p = perspective(row, id);
        return (
          <div className="pf-relation" key={row.id}>
            <button
              ref={(el) => {
                if (el) rows.current.set(row.id, el);
                else rows.current.delete(row.id);
              }}
              title={p.other}
              className="pf-action"
              onClick={() => void go(p.other)}
            >
              {p.forward} · {p.name} ›
            </button>
            <button
              aria-label={"编辑关系 " + p.forward + " · " + p.name}
              onClick={() => setEdit({ row })}
            >
              编辑
            </button>
            <button
              aria-label={"解除关系 " + p.forward + " · " + p.name}
              onClick={() => setEdit({ row, end: true })}
            >
              解除
            </button>
          </div>
        );
      })}
      <details ref={history}>
        <summary>关系变更记录 ({data?.history.length ?? 0})</summary>
        {data?.history.map((r) => (
          <div key={r.id + ":" + r.revision} className="pf-event">
            <small>
              {new Date(r.changedAt).toLocaleString()} · {actions[r.action]} ·{" "}
              {r.id}
            </small>
            <div>
              <button title={r.source.id} onClick={() => void go(r.source.id)}>
                {r.sourceName}
              </button>
              （{r.reverse}） ↔{" "}
              <button title={r.target.id} onClick={() => void go(r.target.id)}>
                {r.targetName}
              </button>
              （{r.forward}）
            </div>
          </div>
        ))}
      </details>
      {edit && (
        <RelationDialog
          {...edit}
          current={current}
          entities={entities}
          workspace={workspace}
          close={(saved) => {
            setEdit(undefined);
            if (!saved) return;
            if (edit.end && history.current) {
              history.current.open = true;
              history.current.querySelector("summary")?.focus();
            } else focusId.current = saved.id;
            setReload((n) => n + 1);
          }}
        />
      )}
    </section>
  );
}
function RelationDialog({
  row,
  end,
  current,
  entities,
  workspace,
  close,
}: Edit &
  Pick<Props, "current" | "entities" | "workspace"> & {
    close: (r?: Relation) => void;
  }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = current.ref.id;
  const initial = row && perspective(row, id);
  const [other, setOther] = useState(initial?.other ?? "");
  const options = entities.filter(
    (e) => e.kind === "organization" && e.ref.id !== id,
  );
  const target = options.find((e) => e.ref.id === other);
  const [index, setIndex] = useState(
    initial
      ? presets.findIndex(
          ([a, b]) => a === initial.forward && b === initial.reverse,
        )
      : 0,
  );
  const [a, setA] = useState(initial?.forward ?? "");
  const [b, setB] = useState(initial?.reverse ?? "");
  const [forward, reverse] = presets[index] ?? [a.trim(), b.trim()];
  const valid = [forward, reverse].every(
    (s) => s && !s.includes("\0") && new TextEncoder().encode(s).length <= 512,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  async function save() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (end && row) {
        close(await workspace.endOrganizationRelation(row.id, row.revision));
        return;
      }
      if (!target || !valid) return;
      const draft: Draft = {
        source: current.ref,
        target: target.ref,
        forward,
        reverse,
        id: row?.id ?? "",
        revision: row?.revision ?? 0,
      };
      close(await workspace.saveOrganizationRelation(draft));
    } catch (e) {
      setError(
        String(e).includes("duplicate organization relation")
          ? "双方已有关联，请更换关系"
          : "关系更新失败，请核对档案版本后重试。",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      aria-labelledby="relation-title"
      className="pf-dialog"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <h2 id="relation-title">
          {end ? "解除这条关系？" : row ? "编辑关系" : "添加关联组织"}
        </h2>
        {end ? (
          <p>
            解除{current.name}与{initial?.name}的「{forward}
            」关系。保留双方档案、人员、其他关系和变更记录。
          </p>
        ) : (
          <>
            <label>
              关联组织
              <select
                disabled={!!row || busy}
                value={other}
                onChange={(e) => setOther(e.target.value)}
              >
                <option value="">请选择另一家组织</option>
                {options.map((o) => (
                  <option key={o.ref.id} value={o.ref.id}>
                    {o.name} · {o.ref.id}
                  </option>
                ))}
              </select>
            </label>
            <label>
              对方是「{current.name}」的
              <select
                disabled={busy}
                value={index}
                onChange={(e) => setIndex(Number(e.target.value))}
              >
                {presets.map(([f, r], i) => (
                  <option key={f} value={i}>
                    {f}（反向为{r}）
                  </option>
                ))}
                <option value={-1}>自定义</option>
              </select>
            </label>
            {index < 0 && (
              <>
                <label>
                  正向称谓
                  <input
                    value={a}
                    disabled={busy}
                    onChange={(e) => setA(e.target.value)}
                  />
                </label>
                <label>
                  反向称谓
                  <input
                    disabled={busy}
                    value={b}
                    onChange={(e) => setB(e.target.value)}
                  />
                </label>
                {!valid && (
                  <small>请分别填写 1–512 字节的称谓，不能包含空字符。</small>
                )}
              </>
            )}
            {target && (
              <div aria-live="polite" className="pf-preview">
                <small>{current.name} 的档案</small>
                <div>
                  {forward} · {target.name}
                </div>
                <small>{target.name} 的档案</small>
                <div>
                  {reverse} · {current.name}
                </div>
              </div>
            )}
          </>
        )}
        {error && <div role="alert">{error}</div>}
        <footer>
          <button
            type="button"
            disabled={busy}
            className="cd-btn cd-btn--ghost"
            onClick={() => close()}
          >
            取消
          </button>
          <button
            className="cd-btn cd-btn--primary"
            disabled={busy || (!end && (!valid || !target))}
          >
            {end ? "确认解除" : "保存关系"}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
