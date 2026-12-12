export function labelEntityKind(kind: string): string {
  switch (kind) {
    case "person":
      return "人物";
    case "organization":
      return "组织";
    case "team":
      return "部门团队";
    case "project":
      return "项目";
    case "topic":
      return "主题";
    default:
      return kind || "实体";
  }
}

export function labelPredicate(predicate: string): string {
  switch (predicate) {
    case "position":
      return "职位";
    case "works_at":
      return "任职于";
    case "interview":
      return "面试";
    case "reports_to":
      return "汇报给";
    case "collaborates_with":
      return "协作于";
    case "responsible_for":
      return "负责";
    case "knows_about":
      return "熟悉领域";
    case "preference":
      return "协作偏好";
    case "decision":
      return "关键决策";
    default:
      return predicate;
  }
}

export function labelClaimLayer(layer: string): string {
  switch (layer) {
    case "fact":
      return "事实";
    case "observation":
      return "观察";
    case "inference":
      return "推断";
    case "hypothesis":
      return "假设";
    default:
      return layer;
  }
}

export function labelClaimStatus(status: string): string {
  switch (status) {
    case "confirmed":
      return "已确认";
    case "pending":
      return "待确认";
    case "rejected":
      return "已拒绝";
    case "superseded":
      return "已替代";
    default:
      return status;
  }
}

export function labelCommitmentStatus(status: string): string {
  switch (status) {
    case "agreed":
      return "正式约定";
    case "tentative":
      return "待定（不计逾期）";
    case "fulfilled":
      return "已履约";
    case "cancelled":
      return "已取消";
    default:
      return status;
  }
}

export function isFormalPredicate(predicate: string): boolean {
  return ["reports_to", "works_at", "position"].includes(predicate);
}
