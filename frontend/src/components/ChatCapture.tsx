import { useEffect, useState } from "react";
import { CaptureCard, type CaptureProps } from "./CaptureCard";

export function ChatCapture({
  task,
  knownId,
  ...props
}: Omit<CaptureProps, "id"> & { task: string; knownId?: string }) {
  const [ids, setIds] = useState<string[]>([]);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const { workspace } = props;
  useEffect(() => {
    let active = true;
    workspace
      .batchesByTask(task)
      .then((rows) => {
        if (!active) return;
        const found = rows
          .filter((row) => row.task === task && (!knownId || knownId === row.batchId))
          .map((row) => row.batchId);
        setIds(found);
        setFailed(Boolean(knownId && !found.length));
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [workspace, task, knownId, retry]);
  if (failed)
    return (
      <div role="alert">
        未能加载明细，请重试后再审批。<button onClick={() => setRetry((n) => n + 1)}>重试加载</button>
      </div>
    );
  return ids.map((id) => <CaptureCard key={id} id={id} {...props} />);
}
