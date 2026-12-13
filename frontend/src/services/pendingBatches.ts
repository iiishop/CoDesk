import type { BatchSummary } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { WorkspaceClient } from "./workspaceClient";

export const BATCH_PAGE_SIZE = 50;
const pendingStates = ["pending", "conflicted", "draft"];

export function isPendingBatch(batch: BatchSummary) {
  return pendingStates.includes(batch.state);
}

// ListBatches pages each state separately. Historical approvals must not
// displace an older pending batch from the count or the overview.
export async function listPendingBatches(workspace: WorkspaceClient) {
  const groups = await Promise.all(pendingStates.map(async (state) => {
    const rows: BatchSummary[] = [];
    for (;;) {
      const page = await workspace.listBatches(state, rows.length);
      rows.push(...page);
      if (page.length < BATCH_PAGE_SIZE) return rows;
    }
  }));
  return [...new Map(groups.flat().map(row => [row.batchId, row])).values()];
}
