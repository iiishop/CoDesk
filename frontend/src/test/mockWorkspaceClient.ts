import { enums } from "./workspaceContract.json";
import { vi } from "vitest";
import type {
  AgentRun,
  Alias,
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
  ProposalDecision,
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
  const exchangeHistory = [...exchanges];
  const messages = new Map<string, string>();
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
  const decisions = new Map<string, ProposalDecision>();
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

  const collections: Record<string, { ref: Ref }[]> = {
    entity: entities,
    exchange: exchanges,
    document: documents,
    commitment: commitments,
    claim: claims,
  };

  function checkRef(ref: Ref, kind = ref.kind, create = false) {
    if (create && !ref.id && !ref.revision && (!ref.kind || ref.kind === kind))
      return;
    if (!enums.object.includes(kind) || ref.kind !== kind || !ref.id)
      throw new Error("invalid object reference");
    const found = collections[kind].find((item) => item.ref.id === ref.id);
    if (!found) throw new Error("object_not_found");
    if (found.ref.revision !== ref.revision)
      throw new Error("revision_conflict");
  }

  function entity(id: string, kind?: string) {
    const found = entities.find((item) => item.ref.id === resolveId(id));
    if (!found || (kind && found.kind !== kind))
      throw new Error("invalid entity");
    return found.ref.id;
  }

  function documentAt(id: string, revision: number) {
    const live = documents.find((d) => d.ref.id === id);
    if (!live) return undefined;
    return revision === 0
      ? live
      : docHistory[id]?.find((d) => d.ref.revision === revision);
  }

  function evidenceBody({ kind, id, revision }: Ref) {
    if (revision < 1) return undefined;
    if (kind === "document") return documentAt(id, revision)?.markdown;
    if (kind === "exchange" && exchanges.some((ex) => ex.ref.id === id))
      return exchangeHistory.find(
        (ex) => ex.ref.id === id && ex.ref.revision === revision,
      )?.body;
    if (kind === "conversation_message" && revision === 1)
      return messages.get(id);
  }

  function checkEvidence(anchor: EvidenceAnchor) {
    if (!enums.source.includes(anchor.source.kind))
      throw new Error("unsupported evidence source");
    const body = evidenceBody(anchor.source);
    if (body === undefined) throw new Error("object_not_found");
    const { startByte, endByte, quote } = anchor;
    if (startByte === 0 && endByte === 0 && quote) {
      const start = body.indexOf(quote);
      if (start < 0 || body.includes(quote, start + quote.length))
        throw new Error("evidence quote must identify a unique position");
    } else if (!(
      startByte >= 0 &&
      endByte > startByte &&
      endByte <= new TextEncoder().encode(body).length
    )) {
      throw new Error("invalid evidence source or range");
    }
  }

  // Like Agent.Decide, serialize the revision check, write and receipt together.
  let decisionTail = Promise.resolve();
  async function applyDecision(decision: ProposalDecision): Promise<Proposal> {
    if (
      !decision.operationId?.trim() ||
      decision.revision < 1 ||
      (decision.decision !== "accept" && decision.decision !== "reject") ||
      (decision.decision === "reject" && decision.edit)
    )
      throw new Error("invalid proposal decision");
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
    if (found.state !== "pending") {
      const prior = decisions.get(found.id);
      if (
        prior &&
        prior.operationId === decision.operationId &&
        prior.decision === decision.decision &&
        prior.revision === decision.revision
      )
        return found;
      throw new Error("revision_conflict");
    }
    if (decision.revision !== found.revision)
      throw new Error("revision_conflict");
    let result: Ref = emptyRef();
    if (decision.decision === "accept") {
      if (
        found.kind === "document" &&
        (decision.edit?.document ?? found.document)
      ) {
        const d = decision.edit?.document ?? found.document!;
        const saved = await client.saveDocument(d);
        result = saved.ref;
      } else if (
        found.kind === "commitment" &&
        (decision.edit?.commitment ?? found.commitment)
      ) {
        const c = decision.edit?.commitment ?? found.commitment!;
        const saved = await client.saveCommitment(c);
        result = saved.ref;
      } else if (
        found.kind === "claim" &&
        (decision.edit?.claim ?? found.claim)
      ) {
        result = (await client.saveClaim(decision.edit?.claim ?? found.claim!))
          .ref;
      } else throw new Error("invalid proposal content");
    }
    const updated: Proposal = {
      ...found,
      revision: found.revision + 1,
      state: decision.decision === "accept" ? "accepted" : "rejected",
      result,
    };
    decisions.set(found.id, { ...decision });
    proposals = proposals.map((p) => (p.id === updated.id ? updated : p));
    return updated;
  }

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
      if (
        !enums.entity.includes(draft.kind) ||
        !draft.name?.trim() ||
        draft.aliases?.some((a: Alias) => !a.text?.trim())
      )
        throw new Error("invalid entity");
      checkRef(draft.ref, "entity", true);
      const isNew = !draft.ref.id;
      const id = isNew ? `ent_${++nextSeq}` : draft.ref.id;
      const rev = isNew ? 1 : draft.ref.revision + 1;
      const existing = entities.find((e) => e.ref.id === id);
      if (existing && existing.kind !== draft.kind)
        throw new Error("entity kind changed");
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
      checkRef(source, "entity");
      checkRef(target, "entity");
      if (source.id === target.id || redirects[target.id] === source.id) {
        throw new Error("merge would create redirect cycle");
      }
      const targetEnt = entities.find((e) => e.ref.id === target.id);
      if (
        !targetEnt ||
        entities.find((e) => e.ref.id === source.id)?.kind !== targetEnt.kind
      )
        throw new Error("invalid entity merge");
      const merged = {
        ...targetEnt,
        ref: { ...target, revision: target.revision + 1 },
      };
      entities[entities.indexOf(targetEnt)] = merged;
      redirects[source.id] = target.id;
      const idx = entities.findIndex((e) => e.ref.id === source.id);
      if (idx >= 0) entities.splice(idx, 1);
      return merged;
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
      if (!draft.title?.trim() || !draft.participants?.length)
        throw new Error("invalid exchange");
      draft.participants.forEach((id: string) => entity(id, "person"));
      checkRef(draft.ref, "exchange", true);
      const id = draft.ref.id || `ex_${++nextSeq}`;
      const saved: ExchangeDraft = {
        ...draft,
        ref: { kind: "exchange", id, revision: (draft.ref.revision || 0) + 1 },
      };
      const idx = exchanges.findIndex((item) => item.ref.id === id);
      if (idx >= 0) exchanges[idx] = saved;
      else exchanges.unshift(saved);
      exchangeHistory.push(saved);
      return saved;
    }),
    recordConversationMessage: vi.fn(async (message) => {
      if (
        !message.sessionId?.trim() ||
        !message.body?.trim() ||
        message.position < 0
      )
        throw new Error("invalid conversation message");
      const id = `msg_${++nextSeq}`;
      messages.set(id, message.body);
      return { kind: "conversation_message", id, revision: 1 };
    }),
    getEvidence: vi.fn(async (id: string) => {
      const ev = evidenceMap[id];
      if (!ev) throw new Error("evidence not found");
      return ev;
    }),

    claimTimeline: vi.fn(async (q) => {
      const refTime = q.validAt || new Date().toISOString();
      return claims.filter((c) => {
        if (
          q.entityId &&
          c.subjectId !== q.entityId &&
          c.objectId !== q.entityId
        )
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
      if (
        !draft.evidence?.length ||
        draft.evidence.length > 20 ||
        Boolean(draft.objectId) === Boolean(draft.value)
      ) {
        throw new Error(
          "claim requires one object or value and supporting evidence",
        );
      }
      if (
        !enums.predicate.includes(draft.predicate) ||
        !enums.layer.includes(draft.layer) ||
        !enums.status.includes(draft.status)
      )
        throw new Error("invalid claim");
      const relationship =
        draft.predicate === "reports_to" ||
        draft.predicate === "collaborates_with";
      const kind = relationship ? "person" : undefined;
      const subject = entity(draft.subjectId, kind);
      const object = draft.objectId && entity(draft.objectId, kind);
      if (draft.projectId) entity(draft.projectId, "project");
      if (
        (relationship && (!object || subject === object)) ||
        (draft.predicate === "reports_to" && draft.projectId) ||
        (draft.predicate === "collaborates_with" &&
          (!draft.projectId || !draft.validTo))
      )
        throw new Error("invalid relationship");
      const validFrom = draft.validFrom || new Date().toISOString();
      if (
        !Number.isFinite(Date.parse(validFrom)) ||
        (draft.validTo && !(Date.parse(draft.validTo) > Date.parse(validFrom)))
      )
        throw new Error("invalid claim interval");

      const previous = claims.find((c) => c.ref.id === draft.supersedes.id);
      if (draft.supersedes.id) {
        checkRef(draft.supersedes, "claim");
        if (
          !previous ||
          previous.changedAt ||
          resolveId(previous.subjectId) !== subject ||
          previous.predicate !== draft.predicate
        )
          throw new Error("revision_conflict");
        if (!enums.mode.includes(draft.replaceMode))
          throw new Error("invalid replacement mode");
        if (
          draft.replaceMode === "transition" &&
          (previous.status !== "confirmed" ||
            draft.status !== "confirmed" ||
            Date.parse(validFrom) <= Date.parse(previous.validFrom) ||
            (previous.validTo &&
              Date.parse(validFrom) > Date.parse(previous.validTo)))
        )
          throw new Error("invalid transition");
        if (draft.replaceMode === "correction" && draft.status === "pending")
          throw new Error("correction requires a decision");
      } else if (draft.replaceMode)
        throw new Error("replacement requires a claim reference");

      for (const anchor of draft.evidence) {
        checkEvidence(anchor);
        if (!enums.stance.includes(anchor.stance || "support"))
          throw new Error("invalid evidence stance");
      }
      const normalizedRefs = draft.evidence.map((anchor: EvidenceAnchor) => ({
        id: `ev_${++nextSeq}`,
        stance: anchor.stance || "support",
      }));
      if (previous) {
        claims[claims.indexOf(previous)] = {
          ...previous,
          ref: { ...previous.ref, revision: previous.ref.revision + 1 },
          changedAt: new Date().toISOString(),
          ...(draft.replaceMode === "transition"
            ? { validTo: validFrom }
            : { status: "superseded" }),
        };
      }
      const saved: Claim = {
        ...draft,
        validFrom,
        ref: { kind: "claim", id: `clm_${++nextSeq}`, revision: 1 },
        recordedAt: new Date().toISOString(),
        evidenceRefs: normalizedRefs,
      };
      claims.push(saved);
      return saved;
    }),

    listCommitments: vi.fn(async (q) => {
      if (
        !enums.direction.includes(q.direction) ||
        (q.direction && !q.personId)
      )
        throw new Error("invalid commitment direction");
      return commitments.filter((c) => {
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
      });
    }),
    getCommitment: vi.fn(async (id: string) => {
      const found = commitments.find((c) => c.ref.id === id);
      if (!found) throw new Error("commitment not found");
      return found;
    }),
    saveCommitment: vi.fn(async (draft) => {
      checkRef(draft.ref, "commitment", true);
      const prev = commitments.find((c) => c.ref.id === draft.ref.id);
      if (
        !enums.commitment.includes(draft.status) ||
        !draft.body?.trim() ||
        entity(draft.promisorId, "person") ===
          entity(draft.promiseeId, "person")
      )
        throw new Error("invalid commitment");
      if (
        draft.exchangeId &&
        !exchanges.some((ex) => ex.ref.id === draft.exchangeId)
      )
        throw new Error("invalid exchange");
      if (
        ((prev?.status === "fulfilled" || prev?.status === "cancelled") &&
          draft.status !== prev.status) ||
        (prev?.status === "agreed" && draft.status === "tentative") ||
        (draft.status === "fulfilled" &&
          ((prev?.status !== "agreed" && prev?.status !== "fulfilled") ||
            (!draft.completion && !prev?.completionEvidenceId))) ||
        (draft.completion && draft.status !== "fulfilled")
      )
        throw new Error("invalid commitment transition");
      if (draft.evidence) checkEvidence(draft.evidence);
      if (draft.completion) checkEvidence(draft.completion);
      const id = draft.ref.id || `cmt_${++nextSeq}`;
      const rev = (draft.ref.revision || 0) + 1;
      const saved: Commitment = {
        ...draft,
        ref: { kind: "commitment", id, revision: rev },
        evidenceId: draft.evidence
          ? `ev_${++nextSeq}`
          : (prev?.evidenceId ?? ""),
        completionEvidenceId: draft.completion
          ? `ev_${++nextSeq}`
          : (prev?.completionEvidenceId ?? ""),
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
      const found = documentAt(id, revision);
      if (!found) throw new Error("object_not_found");
      return found;
    }),
    saveDocument: vi.fn(async (draft) => {
      if (!draft.title?.trim()) throw new Error("invalid Markdown document");
      checkRef(draft.ref, "document", true);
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
      const base = file.filename.split(/[\\/]/).pop() ?? "";
      if (!/\.md$/i.test(base)) throw new Error("expected a .md file");
      return client.saveDocument({
        ref: emptyRef(),
        title: base.slice(0, -3),
        markdown: file.markdown.replace(/^\uFEFF/, ""),
      });
    }),
    exportMarkdown: vi.fn(async (id: string, revision: number) => {
      const found = documentAt(id, revision);
      if (!found) throw new Error("document not found");
      return { filename: `${found.title}.md`, markdown: found.markdown };
    }),

    linkObjects: vi.fn(async (link) => {
      if (
        !enums.role.includes(link.role) ||
        (link.source.kind === link.target.kind &&
          link.source.id === link.target.id)
      )
        throw new Error("invalid link");
      checkRef(link.source);
      checkRef(link.target);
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
          hits.push({
            ref: e.ref,
            title: e.name,
            snippet: `别名/名称命中：${e.name}`,
          });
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
      checkRef(ref);
      const items = collections[ref.kind];
      items.splice(
        items.findIndex((item) => item.ref.id === ref.id),
        1,
      );
    }),
    rebuildSearch: vi.fn(async () => undefined),

    syncContext: vi.fn(async (page) => {
      generation += 1;
      let label = "";
      if (page.ref.kind === "entity") {
        label =
          entities.find((e) => e.ref.id === page.ref.id)?.name ?? page.ref.id;
      } else if (page.ref.kind === "document") {
        label =
          documents.find((d) => d.ref.id === page.ref.id)?.title ?? page.ref.id;
      } else if (page.ref.kind === "exchange") {
        label =
          exchanges.find((ex) => ex.ref.id === page.ref.id)?.title ??
          page.ref.id;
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
    decide: vi.fn((decision: ProposalDecision) => {
      const result = decisionTail.then(() => applyDecision(decision));
      // Each caller gets its own rejection. A failed write must not block retries.
      decisionTail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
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
