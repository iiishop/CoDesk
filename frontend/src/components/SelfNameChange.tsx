import { useEffect, useState } from "react";
import type {
  BatchItem,
  Entity,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { WorkspaceClient } from "../services/workspaceClient";
export function SelfNameChange({
  item,
  workspace,
  quote,
}: {
  item: BatchItem;
  workspace: WorkspaceClient;
  quote: string;
}) {
  const [entity, setEntity] = useState<Entity>();
  const name = item.profile?.aliases?.find(
    (a) => a.scope === "self_name",
  )?.text;
  useEffect(() => {
    if (!item.target) return;
    let live = true;
    workspace
      .resolveEntity(item.target)
      .then((e) => {
        if (live && e.ref.id === item.target && e.ref.revision === item.baseRev)
          setEntity(e);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [workspace, item]);
  const old = entity?.aliases?.find((a) => a.scope === "self_name")?.text;
  return (
    <section>
      <strong>
        待核对 · {item.target ? "更新已有本人档案" : "新建本人档案"}
      </strong>
      <div>
        姓名　{item.target && !entity ? "待核对" : old || "未填写"} → {name}
      </div>
      {item.target && (
        <div>
          目标　{item.target} · v{item.baseRev}
        </div>
      )}
      {entity?.affiliations?.map((a) => (
        <div
          key={[a.organizationId, a.departmentId, a.title, a.validFrom].join(
            "/",
          )}
        >
          保留　
          {[a.organizationName, a.departmentName, a.title]
            .filter(Boolean)
            .join(" / ")}
        </div>
      ))}
      <div>依据　{quote}</div>
    </section>
  );
}
