import type { BatchItem } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";

export type ConflictChoice = "keep_both" | "keep_existing" | "use_new";

interface BatchSelectionState {
  /** Items sent in Review.skip (manual unchecks + cascades from manual unchecks). */
  skipIds: Set<string>;
  /** Downstream items disabled/skipped because a prerequisite was unchecked OR resolved as keep_existing. */
  cascadedBy: Map<string, string>;
  /** Items with a conflict that are active (not skipped/cascaded) and still missing a resolution choice. */
  unresolvedConflicts: BatchItem[];
  /** Strict Review.resolutions payload: ONLY active (non-skipped, non-cascaded) items with a conflict. */
  resolutions: Record<string, ConflictChoice>;
  /** Count of active items (including keep_existing resolutions, excluding manually skipped / cascaded). */
  selectedCount: number;
}

/**
 * Single source of truth for BOTH UI state (checkboxes, counts, disabled button)
 * and the ReviewBatch submission payload (skip + resolutions).
 */
export function computeBatchSelection(
  items: BatchItem[],
  manualSkips: Set<string>,
  conflictChoices: Record<string, ConflictChoice>,
): BatchSelectionState {
  const skipIds = new Set<string>(manualSkips);
  const cascadedBy = new Map<string, string>();
  const blockedForChildren = new Set<string>(manualSkips);

  // Propagate manual-uncheck cascades into skipIds & cascadedBy,
  // and keep_existing cascades into cascadedBy (never into skipIds for the keep_existing item itself).
  let changed = true;
  while (changed) {
    changed = false;
    for (const it of items) {
      if (!skipIds.has(it.id) && !cascadedBy.has(it.id)) {
        if ((it.before || it.priorClaim) && conflictChoices[it.id] === "keep_existing") {
          if (!blockedForChildren.has(it.id)) {
            blockedForChildren.add(it.id);
            changed = true;
          }
        }
      }
      if (skipIds.has(it.id) || cascadedBy.has(it.id)) continue;
      for (const dep of it.depends ?? []) {
        if (blockedForChildren.has(dep)) {
          cascadedBy.set(it.id, cascadedBy.get(dep) ?? dep);
          blockedForChildren.add(it.id);
          if (skipIds.has(dep)) {
            skipIds.add(it.id);
          }
          changed = true;
          break;
        }
      }
    }
  }

  const resolutions: Record<string, ConflictChoice> = {};
  const unresolvedConflicts: BatchItem[] = [];
  let selectedCount = 0;

  for (const it of items) {
    const isInactive = skipIds.has(it.id) || cascadedBy.has(it.id);
    if (isInactive) continue;
    selectedCount += 1;
    if (it.before || it.priorClaim) {
      const choice = conflictChoices[it.id];
      if (choice) {
        resolutions[it.id] = choice;
      } else {
        unresolvedConflicts.push(it);
      }
    }
  }

  return {
    skipIds,
    cascadedBy,
    unresolvedConflicts,
    resolutions,
    selectedCount,
  };
}
