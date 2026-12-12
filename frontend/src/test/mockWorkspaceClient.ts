import { vi } from "vitest";
import type {
  AgentRun,
  Claim,
  Commitment,
  ContextSnapshot,
  Document,
  Entity,
  Evidence,
  EvidenceAnchor,
  ExchangeDraft,
  ModelStatus,
  ObjectLink,
  Proposal,
  Ref,
  SearchHit,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { emptyRef, type WorkspaceClient } from "../services/workspaceClient";

export interface MockWorkspaceSeed {
  entities?: Entity[];
  redirects?: Record<string, string>;
  exchanges?: ExchangeDraft[];
  claims?: Claim[];
  commitments?: Commitment[];
  documents?: Document[];
  links?: ObjectLink[];
  evidence?: Record<string, Evidence>;
  modelStatus?: ModelStatus;
  activeRun?: AgentRun;
  conflictProposalIds?: Set<string>;
}

export function createMockWorkspaceClient(seed: MockWorkspaceSeed = {}) {
  const entities: Entity[] = [...(seed.entities ?? [])];
  const redirects: Record<string, string> = { ...(seed.redirects ?? {}) };
  const exchanges: ExchangeDraft[] = [...(seed.exchanges ?? [])];
  const claims: Claim[] = [...(seed.claims ?? [])];
  const commitments: Commitment[] = [...(seed.commitments ?? [])];
  const documents: Document[] = [...(seed.documents ?? [])];
  const docHistory: Record<string, Document[]> = {};
  for (const d of documents) {
    docHistory[d.ref.id] = [d];
  }
  const links: ObjectLink[] = [...(seed.links ?? [])];
  const evidenceMap: Record<string, Evidence> = { ...(seed.evidence ?? {}) };
  let modelStatus: ModelStatus = seed.modelStatus ?? {
    provider: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    model: "",
    hasKey: false,
    state: "needs_model",
  };
  let generation = 0;
  let lastContext: ContextSnapshot = {
    schemaVersion: 1,
    ref: emptyRef(),
    generation: 0,
    label: "",
  };
  let proposals: Proposal[] = [...(seed.activeRun?.proposals ?? [])];
  const conflictProposalIds = seed.conflictProposalIds ?? new Set<string>();
  let nextSeq = 100;

  const resolveId = (id: string): string => {
    let cur = id;
    const seen = new Set<string>();
    while (redirects[cur] && !seen.has(cur)) {
      seen.add(cur);
      cur = redirects[cur];
    }
    return cur;
  };

  const client: WorkspaceClient = {
    listEntities: vi.fn(async (kind: string) =>
      entities.filter((e) => !kind || e.kind === kind),
    ),
    resolveEntity: vi.fn(async (id: string) => {
      const canonical = resolveId(id);
      const found = entities.find((e) => e.ref.id === canonical);
      if (!found) throw new Error(`entity not found: ${id}`);
      return found;
    }),
    saveEntity: vi.fn(async (draft) => {
      const isNew = !draft.ref.id;
      const id = isNew ? `ent_${++nextSeq}` : draft.ref.id;
      const rev = isNew ? 1 : draft.ref.revision + 1;
      const existing = entities.find((e) => e.ref.id === id);
      const saved: Entity = {
        ref: { kind: "entity", id, revision: rev },
        kind: draft.kind,
        name: draft.name,
        aliases:
          draft.aliases !== null ? draft.aliases : (existing?.aliases ?? []),
        redirectTo: "",
      };
      const idx = entities.findIndex((e) => e.ref.id === id);
      if (idx >= 0) entities[idx] = saved;
      else entities.push(saved);
      return saved;
    }),
    mergeEntities: vi.fn(async (source: Ref, target: Ref) => {
      if (source.id === target.id || redirects[target.id] === source.id) {
        throw new Error("merge would create redirect cycle");
      }
      const targetEnt = entities.find((e) => e.ref.id === target.id);
      if (!targetEnt) throw new Error("target not found");
      redirects[source.id] = target.id;
      const idx = entities.findIndex((e) => e.ref.id === source.id);
      if (idx >= 0) entities.splice(idx, 1);
      return targetEnt;
    }),

    listExchanges: vi.fn(async (personId: string) =>
      personId
        ? exchanges.filter((ex) => ex.participants?.includes(personId))
        : exchanges,
    ),
    getExchange: vi.fn(async (id: string) => {
      const found = exchanges.find((ex) => ex.ref.id === id);
      if (!found) throw new Error("exchange not found");
      return found;
    }),
    saveExchange: vi.fn(async (draft) => {
      const id = draft.ref.id || `ex_${++nextSeq}`;
      const saved: ExchangeDraft = {
        ...draft,
        ref: { kind: "exchange", id, revision: (draft.ref.revision || 0) + 1 },
      };
      exchanges.unshift(saved);
      return saved;
    }),
    recordConversationMessage: vi.fn(async () => ({
      kind: "conversation_message",
      id: `msg_${++nextSeq}`,
      revision: 1,
    })),
    getEvidence: vi.fn(async (id: string) => {
      const ev = evidenceMap[id];
      if (!ev) throw new Error("evidence not found");
      return ev;
    }),

    claimTimeline: vi.fn(async (q) => {
      const refTime = q.validAt || new Date().toISOString();
      return claims.filter((c) => {
        if (q.entityId && c.subjectId !== q.entityId && c.objectId !== q.entityId)
          return false;
        if (q.predicate && c.predicate !== q.predicate) return false;
        if (!q.includeHistory) {
          if (c.status === "superseded" || c.status === "rejected")
            return false;
          if (c.validFrom && c.validFrom > refTime) return false;
          if (c.validTo && c.validTo <= refTime) return false;
        }
        return true;
      });
    }),
    saveClaim: vi.fn(async (draft) => {
      if (!draft.evidence || draft.evidence.length === 0) {
        throw new Error("claim requires one object or value and supporting evidence");
      }
      const normalizedRefs = draft.evidence.map((anchor: EvidenceAnchor) => {
        const stance = anchor.stance || "support";
        if (stance !== "support" && stance !== "contradict") {
          throw new Error("invalid evidence stance");
        }
        return { id: `ev_${++nextSeq}`, stance };
      });
      if (draft.supersedes.id) {
        const prevIdx = claims.findIndex((c) => c.ref.id === draft.supersedes.id);
        if (prevIdx >= 0) {
          if (claims[prevIdx].changedAt) {
            throw new Error(
              "revision_conflict: claim has already been transitioned or corrected",
            );
          }
          const changedAt = new Date().toISOString();
          if (draft.replaceMode === "transition") {
            claims[prevIdx] = {
              ...claims[prevIdx],
              validTo: draft.validFrom,
              changedAt,
            };
          } else if (draft.replaceMode === "correction") {
            claims[prevIdx] = {
              ...claims[prevIdx],
              status: "superseded",
              changedAt,
            };
          }
        }
      }
      const saved: Claim = {
        ...draft,
        ref: { kind: "claim", id: `clm_${++nextSeq}`, revision: 1 },
        recordedAt: new Date().toISOString(),
        evidenceRefs: normalizedRefs,
      };
      claims.push(saved);
      return saved;
    }),

    listCommitments: vi.fn(async (q) =>
      commitments.filter((c) => {
        if (q.personId) {
          if (q.direction === "outgoing" && c.promisorId !== q.personId)
            return false;
          if (q.direction === "incoming" && c.promiseeId !== q.personId)
            return false;
          if (
            !q.direction &&
            c.promisorId !== q.personId &&
            c.promiseeId !== q.personId
          )
            return false;
        }
        if (q.openOnly && c.status !== "agreed" && c.status !== "tentative")
          return false;
        return true;
      }),
    ),
    getCommitment: vi.fn(async (id: string) => {
      const found = commitments.find((c) => c.ref.id === id);
      if (!found) throw new Error("commitment not found");
      return found;
    }),
    saveCommitment: vi.fn(async (draft) => {
      const id = draft.ref.id || `cmt_${++nextSeq}`;
      const rev = (draft.ref.revision || 0) + 1;
      const saved: Commitment = {
        ...draft,
        ref: { kind: "commitment", id, revision: rev },
        evidenceId: "",
        completionEvidenceId: draft.completion ? `ev_${++nextSeq}` : "",
      };
      const idx = commitments.findIndex((c) => c.ref.id === id);
      if (idx >= 0) commitments[idx] = saved;
      else commitments.push(saved);
      return saved;
    }),

    listDocuments: vi.fn(async () =>
      documents.map((d) => ({
        ref: d.ref,
        title: d.title,
        recordedAt: d.recordedAt,
      })),
    ),
    getDocument: vi.fn(async (id: string, revision: number) => {
      if (revision > 0 && docHistory[id]) {
        const revDoc = docHistory[id].find((d) => d.ref.revision === revision);
        if (revDoc) return revDoc;
      }
      const found = documents.find((d) => d.ref.id === id);
      if (!found) throw new Error("document not found");
      return found;
    }),
    saveDocument: vi.fn(async (draft) => {
      const isNew = !draft.ref.id;
      const id = isNew ? `doc_${++nextSeq}` : draft.ref.id;
      const rev = isNew ? 1 : draft.ref.revision + 1;
      const saved: Document = {
        ref: { kind: "document", id, revision: rev },
        title: draft.title,
        markdown: draft.markdown,
        recordedAt: new Date().toISOString(),
      };
      const idx = documents.findIndex((d) => d.ref.id === id);
      if (idx >= 0) documents[idx] = saved;
      else documents.unshift(saved);
      docHistory[id] = [saved, ...(docHistory[id] ?? [])];
      return saved;
    }),
    documentHistory: vi.fn(async (id: string) => docHistory[id] ?? []),
    importMarkdown: vi.fn(async (file) => {
      const id = `doc_${++nextSeq}`;
      const saved: Document = {
        ref: { kind: "document", id, revision: 1 },
        title: file.filename.replace(/\.md$/i, ""),
        markdown: file.markdown,
        recordedAt: new Date().toISOString(),
      };
      documents.unshift(saved);
      docHistory[id] = [saved];
      return saved;
    }),
    exportMarkdown: vi.fn(async (id: string) => {
      const found = documents.find((d) => d.ref.id === id);
      if (!found) throw new Error("document not found");
      return { filename: `${found.title}.md`, markdown: found.markdown };
    }),

    linkObjects: vi.fn(async (link) => {
      const saved: ObjectLink = {
        id: `lnk_${++nextSeq}`,
        source: link.source,
        target: link.target,
        role: link.role,
      };
      links.push(saved);
      return saved;
    }),
    listLinks: vi.fn(async (kind: string, id: string) =>
      links.filter(
        (l) =>
          (l.source.kind === kind && l.source.id === id) ||
          (l.target.kind === kind && l.target.id === id),
      ),
    ),
    search: vi.fn(async (query: string) => {
      const q = query.trim().toLowerCase();
      if (!q) return [];
      const hits: SearchHit[] = [];
      for (const e of entities) {
        if (
          e.name.toLowerCase().includes(q) ||
          e.aliases?.some((a) => a.text.toLowerCase().includes(q))
        ) {
          hits.push({ ref: e.ref, title: e.name, snippet: `别名/名称命中：${e.name}` });
        }
      }
      for (const d of documents) {
        if (
          d.title.toLowerCase().includes(q) ||
          d.markdown.toLowerCase().includes(q)
        ) {
          hits.push({
            ref: d.ref,
            title: d.title,
            snippet: d.markdown.slice(0, 80),
          });
        }
      }
      for (const ex of exchanges) {
        if (
          ex.title.toLowerCase().includes(q) ||
          ex.body.toLowerCase().includes(q)
        ) {
          hits.push({
            ref: ex.ref,
            title: ex.title,
            snippet: ex.body.slice(0, 80),
          });
        }
      }
      return hits;
    }),
    deleteObject: vi.fn(async (ref: Ref) => {
      if (ref.kind === "document") {
        const idx = documents.findIndex((d) => d.ref.id === ref.id);
        if (idx >= 0) documents.splice(idx, 1);
      } else if (ref.kind === "entity") {
        const idx = entities.findIndex((e) => e.ref.id === ref.id);
        if (idx >= 0) entities.splice(idx, 1);
      }
    }),
    rebuildSearch: vi.fn(async () => undefined),

    syncContext: vi.fn(async (page) => {
      generation += 1;
      let label = "";
      if (page.ref.kind === "entity") {
        label = entities.find((e) => e.ref.id === page.ref.id)?.name ?? page.ref.id;
      } else if (page.ref.kind === "document") {
        label = documents.find((d) => d.ref.id === page.ref.id)?.title ?? page.ref.id;
      } else if (page.ref.kind === "exchange") {
        label = exchanges.find((ex) => ex.ref.id === page.ref.id)?.title ?? page.ref.id;
      }
      lastContext = { ...page, generation, label };
      return lastContext;
    }),
    getContext: vi.fn(async () => lastContext),
    generate: vi.fn(async (gen: number, kind: string) => {
      if (seed.activeRun) {
        proposals = [...(seed.activeRun.proposals ?? [])];
        return { ...seed.activeRun, generation: gen, kind };
      }
      return {
        id: `run_${++nextSeq}`,
        revision: 1,
        generation: gen,
        kind,
        proposals: [],
        invalidProposals: 0,
      };
    }),
    listActiveProposals: vi.fn(async () => proposals),
    decide: vi.fn(async (decision) => {
      if (
        decision.decision === "accept" &&
        conflictProposalIds.has(decision.id)
      ) {
        throw new Error(
          "revision_conflict: source object was updated after proposal generation",
        );
      }
      const found = proposals.find((p) => p.id === decision.id);
      if (!found) throw new Error("proposal not found");
      let result: Ref = emptyRef();
      if (decision.decision === "accept") {
        if (found.kind === "document" && (decision.edit?.document ?? found.document)) {
          const d = decision.edit?.document ?? found.document!;
          const saved = await client.saveDocument(d);
          result = saved.ref;
        } else if (found.kind === "commitment" && (decision.edit?.commitment ?? found.commitment)) {
          const c = decision.edit?.commitment ?? found.commitment!;
          const saved = await client.saveCommitment(c);
          result = saved.ref;
        } else {
          result = { kind: found.kind, id: `res_${++nextSeq}`, revision: 1 };
        }
      }
      const updated: Proposal = {
        ...found,
        revision: found.revision + 1,
        state: decision.decision === "accept" ? "accepted" : "rejected",
        result,
      };
      proposals = proposals.map((p) => (p.id === updated.id ? updated : p));
      return updated;
    }),

    getModelConfig: vi.fn(async () => modelStatus),
    setModelConfig: vi.fn(async (input) => {
      const hasKey = input.clearKey
        ? false
        : Boolean(input.apiKey) || modelStatus.hasKey;
      modelStatus = {
        provider: input.provider || modelStatus.provider,
        baseUrl: input.baseUrl || modelStatus.baseUrl,
        model: input.model || modelStatus.model,
        hasKey,
        state: hasKey ? "ready" : "needs_model",
      };
      return modelStatus;
    }),
    testModelConfig: vi.fn(async () => undefined),
  };

  return { client, entities, documents, exchanges, commitments, claims };
}
