import { useEffect, useMemo, useState } from "react";
import type { Status } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import type {
  Commitment,
  DocumentSummary,
  Entity,
  ExchangeDraft,
  ModelStatus,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { PlusIcon } from "../components/Icons";
import { RecoveryDigestCard } from "../components/RecoveryDigestCard";
import {
  isSummaryItem,
  type EventClient,
  type Item as InboxItem,
} from "../services/eventClient";
import {
  daysOverdue,
  formatShortDate,
  type WorkspaceClient,
} from "../services/workspaceClient";
import type { RuntimeViewModel } from "../state/formatters";
import type {
  AppRoute,
  NavigateOptions,
  SystemSectionId,
} from "../state/router";

interface WorkspaceViewProps {
  status: Status;
  viewModel: RuntimeViewModel;
  modelStatus: ModelStatus | null;
  workspace: WorkspaceClient;
  eventClient: EventClient;
  refreshTick: number;
  eventsTick: number;
  onEventsMutated: () => void;
  onNavigate: (
    next: AppRoute,
    options?: NavigateOptions | SystemSectionId,
  ) => void;
}

export function WorkspaceView({
  viewModel,
  modelStatus,
  workspace,
  eventClient,
  refreshTick,
  eventsTick,
  onEventsMutated,
  onNavigate,
}: WorkspaceViewProps) {
  const [loading, setLoading] = useState(true);
  const [entities, setEntities] = useState<Entity[]>([]);
  const [commitments, setCommitments] = useState<Commitment[]>([]);
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [exchanges, setExchanges] = useState<ExchangeDraft[]>([]);
  const [unreadSummary, setUnreadSummary] = useState<InboxItem | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    Promise.all([
      workspace.listEntities("").catch(() => []),
      workspace
        .listCommitments({
          personId: "",
          direction: "",
          openOnly: true,
          overdueAt: "",
        })
        .catch(() => []),
      workspace.listDocuments().catch(() => []),
      workspace.listExchanges("").catch(() => []),
    ]).then(([ents, comms, docs, exs]) => {
      if (!active) return;
      setEntities(ents);
      setCommitments(comms);
      setDocuments(docs);
      setExchanges(exs);
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [workspace, refreshTick]);

  useEffect(() => {
    let active = true;
    eventClient
      .inbox()
      .then((box) => {
        if (!active) return;
        const latestUnread = (box.items ?? []).find(
          (item) => isSummaryItem(item) && item.readAt === 0,
        );
        setUnreadSummary(latestUnread ?? null);
      })
      .catch(() => {
        if (active) setUnreadSummary(null);
      });
    return () => {
      active = false;
    };
  }, [eventClient, eventsTick, refreshTick]);

  const entityMap = useMemo(() => {
    const map = new Map<string, Entity>();
    for (const e of entities) {
      map.set(e.ref.id, e);
    }
    return map;
  }, [entities]);

  const meEntity = useMemo(() => {
    return (
      entities.find(
        (e) =>
          e.kind === "person" &&
          (e.name === "我" ||
            e.name.toLowerCase() === "me" ||
            e.aliases?.some((a) => a.text === "我")),
      ) ?? null
    );
  }, [entities]);

  const { outgoingAgreed, incomingAgreed, tentativeCount } = useMemo(() => {
    const agreed = commitments.filter((c) => c.status === "agreed");
    const tentative = commitments.filter((c) => c.status === "tentative");
    if (meEntity) {
      return {
        outgoingAgreed: agreed
          .filter((c) => c.promisorId === meEntity.ref.id)
          .slice(0, 4),
        incomingAgreed: agreed
          .filter((c) => c.promiseeId === meEntity.ref.id)
          .slice(0, 4),
        tentativeCount: tentative.length,
      };
    }
    const half = Math.ceil(agreed.length / 2);
    return {
      outgoingAgreed: agreed.slice(0, Math.min(4, half)),
      incomingAgreed: agreed.slice(half, half + 4),
      tentativeCount: tentative.length,
    };
  }, [commitments, meEntity]);

  const hasAnyCommitment =
    outgoingAgreed.length > 0 ||
    incomingAgreed.length > 0 ||
    tentativeCount > 0;

  const recentDocs = useMemo(() => documents.slice(0, 4), [documents]);
  const recentExchanges = useMemo(() => exchanges.slice(0, 4), [exchanges]);

  const needsNode = viewModel.isDegradedWithoutNode;
  const needsModel = !needsNode && (!modelStatus || !modelStatus.hasKey);

  return (
    <>
      {unreadSummary && (
        <RecoveryDigestCard
          summary={unreadSummary}
          eventClient={eventClient}
          compactMode
          onMarkRead={async (id) => {
            await eventClient.markRead(id);
            setUnreadSummary(null);
            onEventsMutated();
          }}
          onNavigate={onNavigate}
          onOpenSubject={async (subjectType, subjectId) => {
            if (subjectType === "commitment") {
              try {
                const comm = await workspace.getCommitment(subjectId);
                onNavigate("organization", {
                  params: {
                    entity: comm.promisorId || comm.promiseeId,
                    tab: "commitments",
                    commitment: subjectId,
                  },
                });
              } catch {
                onNavigate("organization", {
                  params: { tab: "commitments", commitment: subjectId },
                });
              }
            } else if (subjectType === "exchange") {
              try {
                const ex = await workspace.getExchange(subjectId);
                onNavigate("organization", {
                  params: {
                    entity: ex.participants?.[0] ?? "",
                    tab: "exchanges",
                    exchange: subjectId,
                  },
                });
              } catch {
                onNavigate("organization", {
                  params: { tab: "exchanges", exchange: subjectId },
                });
              }
            }
          }}
        />
      )}

      <section
        className="cd-island cd-island--hero"
        aria-labelledby="ws-hero-title"
      >
        <div className="cd-island-header">
          <div className="cd-island-title-group">
            <h2 id="ws-hero-title" className="cd-island-title">
              今日工作台
            </h2>
          </div>

          <div className="cd-actions">
            <button
              type="button"
              className="cd-btn cd-btn--primary cd-btn--sm cd-btn--has-icon"
              onClick={() =>
                onNavigate("organization", { params: { compose: "exchange" } })
              }
            >
              <PlusIcon size={14} />
              <span>记录一次交流</span>
            </button>
            <button
              type="button"
              className="cd-btn cd-btn--ghost cd-btn--sm"
              onClick={() =>
                onNavigate("workitems", { params: { new: "1" } })
              }
            >
              新建事项
            </button>
            <button
              type="button"
              className="cd-btn cd-btn--ghost cd-btn--sm"
              onClick={() =>
                onNavigate("documents", { params: { new: "1" } })
              }
            >
              新建文档
            </button>
          </div>
        </div>

        {loading ? (
          <div className="cd-ws-two-col">
            <div className="cd-tint-box">
              <div className="cd-skeleton" style={{ width: "40%" }} />
              <div className="cd-skeleton" style={{ width: "90%", height: 40 }} />
            </div>
            <div className="cd-tint-box">
              <div className="cd-skeleton" style={{ width: "40%" }} />
              <div className="cd-skeleton" style={{ width: "86%", height: 40 }} />
            </div>
          </div>
        ) : !hasAnyCommitment ? (
          <div className="cd-empty-state">
            <h3 className="cd-empty-title">还没有待跟进的承诺</h3>
            <p className="cd-empty-desc">
              记录一次工作交流，或直接让 Personal Agent 帮你整理双方约定。
            </p>
            <button
              type="button"
              className="cd-btn cd-btn--primary cd-btn--sm"
              onClick={() =>
                onNavigate("organization", { params: { compose: "exchange" } })
              }
            >
              记录交流
            </button>
          </div>
        ) : (
          <div className="cd-ws-two-col">
            <div className="cd-tint-box">
              <div className="cd-island-header">
                <strong style={{ fontSize: 14 }}>我承诺他人</strong>
                <button
                  type="button"
                  className="cd-btn cd-btn--ghost cd-btn--sm"
                  onClick={() =>
                    onNavigate("organization", {
                      params: { tab: "commitments" },
                    })
                  }
                >
                  查看全部
                </button>
              </div>
              <div className="cd-ws-list">
                {outgoingAgreed.length === 0 ? (
                  <p className="cd-hint">暂无进行中的正式约定。</p>
                ) : (
                  outgoingAgreed.map((c) => {
                    const overdue = daysOverdue(c.dueAt);
                    const targetName =
                      entityMap.get(c.promiseeId)?.name ?? c.promiseeId;
                    return (
                      <button
                        key={c.ref.id}
                        type="button"
                        className="cd-ws-row cd-ws-row--flat"
                        onClick={() =>
                          onNavigate("organization", {
                            params: {
                              entity: c.promiseeId,
                              tab: "commitments",
                            },
                          })
                        }
                      >
                        <span className="cd-ws-row-main">
                          <span className="cd-ws-row-title">{c.body}</span>
                          <span className="cd-ws-row-sub">
                            对象：{targetName}
                            {c.dueAt ? ` · 截止 ${formatShortDate(c.dueAt)}` : ""}
                          </span>
                        </span>
                        {overdue > 0 && (
                          <span className="cd-badge cd-badge--error cd-tabular">
                            已逾期 {overdue} 天
                          </span>
                        )}
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            <div className="cd-tint-box">
              <div className="cd-island-header">
                <strong style={{ fontSize: 14 }}>他人承诺我</strong>
                <button
                  type="button"
                  className="cd-btn cd-btn--ghost cd-btn--sm"
                  onClick={() =>
                    onNavigate("organization", {
                      params: { tab: "commitments" },
                    })
                  }
                >
                  查看全部
                </button>
              </div>
              <div className="cd-ws-list">
                {incomingAgreed.length === 0 ? (
                  <p className="cd-hint">暂无待对方履约的正式约定。</p>
                ) : (
                  incomingAgreed.map((c) => {
                    const overdue = daysOverdue(c.dueAt);
                    const fromName =
                      entityMap.get(c.promisorId)?.name ?? c.promisorId;
                    return (
                      <button
                        key={c.ref.id}
                        type="button"
                        className="cd-ws-row cd-ws-row--flat"
                        onClick={() =>
                          onNavigate("organization", {
                            params: {
                              entity: c.promisorId,
                              tab: "commitments",
                            },
                          })
                        }
                      >
                        <span className="cd-ws-row-main">
                          <span className="cd-ws-row-title">{c.body}</span>
                          <span className="cd-ws-row-sub">
                            承诺方：{fromName}
                            {c.dueAt ? ` · 截止 ${formatShortDate(c.dueAt)}` : ""}
                          </span>
                        </span>
                        {overdue > 0 && (
                          <span className="cd-badge cd-badge--error cd-tabular">
                            已逾期 {overdue} 天
                          </span>
                        )}
                      </button>
                    );
                  })
                )}
              </div>
              {tentativeCount > 0 && (
                <p className="cd-hint cd-tabular" style={{ marginTop: 8 }}>
                  另有 {tentativeCount} 条待定提及（不计逾期）
                </p>
              )}
            </div>
          </div>
        )}
      </section>

      <section
        className="cd-island cd-island--quiet"
        aria-labelledby="ws-recent-title"
      >
        <div className="cd-island-header">
          <h2 id="ws-recent-title" className="cd-island-title">
            最近动态与本地工作空间
          </h2>
        </div>

        {needsNode && (
          <div className="cd-notice cd-notice--warn" role="status">
            <span>
              未检测到可用 Node.js，组织档案、文档编辑与全文检索可继续离线使用；启用
              Personal Agent 需先安装 Node.js。
            </span>
            <button
              type="button"
              className="cd-btn cd-btn--sm"
              onClick={() => onNavigate("system", "system-node")}
            >
              配置 Node.js
            </button>
          </div>
        )}

        {needsModel && (
          <div className="cd-notice cd-notice--warn" role="status">
            <span>
              尚未配置模型 API Key，本地读写与检索正常可用；配置后可开启交流提取与会前简报。
            </span>
            <button
              type="button"
              className="cd-btn cd-btn--sm"
              onClick={() => onNavigate("system", "system-model")}
            >
              配置模型 API
            </button>
          </div>
        )}

        <div className="cd-ws-two-col">
          <div className="cd-tint-box">
            <div className="cd-island-header">
              <strong style={{ fontSize: 14 }}>最近编辑的文档</strong>
              <button
                type="button"
                className="cd-btn cd-btn--ghost cd-btn--sm"
                onClick={() => onNavigate("documents")}
              >
                全部文档
              </button>
            </div>
            <div className="cd-ws-list">
              {recentDocs.length === 0 ? (
                <p className="cd-hint">还没有本地 Markdown 文档。</p>
              ) : (
                recentDocs.map((doc) => (
                  <button
                    key={doc.ref.id}
                    type="button"
                    className="cd-ws-row"
                    onClick={() =>
                      onNavigate("documents", { params: { doc: doc.ref.id } })
                    }
                  >
                    <span className="cd-ws-row-main">
                      <span className="cd-ws-row-title">
                        {doc.title || "未命名文档"}
                      </span>
                      <span className="cd-ws-row-sub cd-tabular">
                        v{doc.ref.revision} · {formatShortDate(doc.recordedAt)}
                      </span>
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>

          <div className="cd-tint-box">
            <div className="cd-island-header">
              <strong style={{ fontSize: 14 }}>最近交流记录</strong>
              <button
                type="button"
                className="cd-btn cd-btn--ghost cd-btn--sm"
                onClick={() =>
                  onNavigate("organization", { params: { tab: "exchanges" } })
                }
              >
                全部交流
              </button>
            </div>
            <div className="cd-ws-list">
              {recentExchanges.length === 0 ? (
                <p className="cd-hint">还没有工作交流记录。</p>
              ) : (
                recentExchanges.map((ex) => (
                  <button
                    key={ex.ref.id}
                    type="button"
                    className="cd-ws-row"
                    onClick={() =>
                      onNavigate("organization", {
                        params: {
                          entity: ex.participants?.[0] ?? "",
                          tab: "exchanges",
                          exchange: ex.ref.id,
                        },
                      })
                    }
                  >
                    <span className="cd-ws-row-main">
                      <span className="cd-ws-row-title">
                        {ex.title || "未命名交流"}
                      </span>
                      <span className="cd-ws-row-sub cd-tabular">
                        {formatShortDate(ex.occurredAt)}
                        {ex.context ? ` · ${ex.context}` : ""}
                      </span>
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
