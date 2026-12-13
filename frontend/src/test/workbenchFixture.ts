import type { Batch } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { MockEventSeed } from "./mockEventClient";

// Stand-in for a conversation proposal using the current main branch schema.
export function proposal(conflict = false): Batch {
  return {
    batchId: "meeting", rev: 1, task: "chat", digest: "meeting-1",
    state: "pending", skipped: [],
    items: [{
      id: "launch", kind: "knowledge_record", title: "周会记录 · 确认交付时间",
      body: "周五交付首版",
      before: conflict ? {
        id: "previous", rev: 1, type: "plan", title: "交付时间", body: "周四交付首版", values: null,
      } : null,
    }],
  };
}

export function reminders(): MockEventSeed {
  const time = Math.floor(Date.now() / 1000) - 120;
  return {
    events: [{
      id: "due", title: "项目计划即将到期", workItemId: "", sourceKey: "due",
      schemaVersion: 1, providerId: "local", sourceType: "commitment", kind: "due",
      subjectType: "commitment", subjectId: "plan", revision: 1, snapshot: "{}",
      occurredAt: time, receivedAt: time, outcome: "triggered",
    }],
    edges: { due: [{
      ruleTitle: "承诺到期提醒", explanation: "项目计划将在一天内到期。",
      ruleId: "due", ruleVersion: 1, enabled: true, outcome: "triggered",
      targetType: "inbox", targetId: "notice", reasonCode: "", createdAt: time,
    }] },
    items: [{
      id: "notice", eventId: "due", title: "提醒林晨确认项目计划",
      readAt: 0, createdAt: time, summaryId: "", count: 1,
    }],
  };
}
