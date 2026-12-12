/// <reference types="vite/client" />
import { emptyProfile } from "./profileFixture";
import { createElement } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { OrganizationView } from "../views/OrganizationView";
import timeline from "../views/organization/DualTimelinePanel.tsx?raw";
import commitmentsPanel from "../views/organization/CommitmentsPanel.tsx?raw";
import documentsView from "../views/DocumentsView.tsx?raw";
import agentDock from "../components/PersonalAgentDock.tsx?raw";
import { expect, it, vi } from "vitest";
import type { ProposalContent } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import {
  emptyRef,
  normalizeModelSettings,
} from "../services/workspaceClient";
import labels from "../views/organization/orgLabels.ts?raw";
import { createMockWorkspaceClient } from "./mockWorkspaceClient";
import contract from "./workspaceContract.json";

const { enums, first, steps } = contract;
const ref = { kind: "claim", id: "claim-1", revision: 1 };
const person = {
  ref: { ...ref, kind: "entity", id: first.subjectId },
  kind: "person",
  name: "Ada",
  ...emptyProfile(),
  aliases: null,
  redirectTo: "",
};
const other = { ...person, ref: { ...person.ref, id: "person-2" } };
const doc = {
  ref: { ...ref, kind: "document", id: "doc-1" },
  title: "Food",
  markdown: "tea",
  recordedAt: "",
};
const current = { ...first, ref, recordedAt: "", evidenceRefs: null };
const seed = { entities: [person, other], documents: [doc], claims: [current] };
const draft = steps[0].draft;

it("replays the real Go write sequence including stale and already-changed revisions", async () => {
  const { client, claims } = createMockWorkspaceClient(seed);
  for (const step of steps) {
    if (step.edit) await client.saveDocument(step.edit);
    const before = structuredClone(claims);
    if (step.error) {
      await expect(client.saveClaim(step.draft)).rejects.toThrow(step.error);
      expect(claims).toEqual(before);
    } else {
      await expect(client.saveClaim(step.draft)).resolves.toMatchObject({
        supersedes: ref,
      });
      expect(claims[0].changedAt).toBeTruthy();
      expect(claims[0].ref.revision).toBe(2);
    }
  }
});

it("keeps UI label cases aligned with Go, including the read-only superseded state", () => {
  for (const [name, values] of Object.entries({
    EntityKind: enums.entity,
    Predicate: enums.predicate,
    ClaimLayer: enums.layer,
    ClaimStatus: [...enums.status, "superseded"],
    CommitmentStatus: enums.commitment,
  })) {
    const body = labels
      .split("function label" + name + "(")[1]
      .split("export function")[0];
    expect(
      [...body.matchAll(/case\s+["']([^"']+)["']/g)].map((m) => m[1]).sort(),
    ).toEqual([...values].sort());
  }
});

it("rejects invalid claim fields independently", async () => {
  const { client } = createMockWorkspaceClient(seed);
  const valid = { ...draft, supersedes: emptyRef(), replaceMode: "" };
  const anchor = draft.evidence![0];
  for (const patch of [
    { subjectId: "" },
    { value: "" },
    { predicate: "unknown" },
    { status: "superseded" },
    { layer: "unknown" },
    { replaceMode: "transition" },
    { supersedes: ref, replaceMode: "unknown" },
    { evidence: [{ ...anchor, source: { ...doc.ref, kind: "entity" } }] },
    { evidence: [{ ...anchor, quote: "" }] },
  ])
    await expect(client.saveClaim({ ...valid, ...patch })).rejects.toThrow();
  for (const layer of enums.layer) await client.saveClaim({ ...valid, layer });
  for (const status of enums.status)
    await client.saveClaim({ ...valid, status });
  for (const stance of enums.stance)
    await client.saveClaim({ ...valid, evidence: [{ ...anchor, stance }] });
});

it("checks entity, exchange, document, commitment and link writes before mutation", async () => {
  const { client } = createMockWorkspaceClient(seed);
  const stale = { ...person.ref, revision: 2 };
  const commitment = {
    ref: emptyRef(),
    promisorId: person.ref.id,
    promiseeId: other.ref.id,
    exchangeId: "",
    body: "review",
    status: "agreed",
    evidence: null,
    completion: null,
    dueAt: "",
  };
  const link = { source: person.ref, target: doc.ref, role: "related" };
  await expect(
    client.recordConversationMessage({ sessionId: "", body: "", position: 0 }),
  ).rejects.toThrow();
  await expect(
    client.importMarkdown({ filename: ".md", markdown: "" }),
  ).rejects.toThrow();
  await expect(
    client.listCommitments({
      personId: "",
      direction: "invalid",
      openOnly: false,
      overdueAt: "",
    }),
  ).rejects.toThrow();
  await expect(
    client.saveEntity({ ...person, kind: "unknown", ref: emptyRef() }),
  ).rejects.toThrow();
  await expect(client.saveEntity({ ...person, name: " " })).rejects.toThrow();
  await expect(client.saveEntity({ ...person, ref: stale })).rejects.toThrow(
    "revision_conflict",
  );
  await expect(
    client.saveExchange({
      ref: emptyRef(),
      title: "x",
      participants: [],
      occurredAt: "",
      body: "",
      context: "",
    }),
  ).rejects.toThrow();
  await expect(client.saveDocument({ ...doc, title: " " })).rejects.toThrow();
  await expect(
    client.saveDocument({ ...doc, ref: { ...doc.ref, revision: 0 } }),
  ).rejects.toThrow("revision_conflict");
  for (const patch of [
    { body: "" },
    { status: "unknown" },
    { status: "fulfilled" },
    { promiseeId: "" },
  ])
    await expect(
      client.saveCommitment({ ...commitment, ...patch }),
    ).rejects.toThrow();
  await expect(
    client.linkObjects({ ...link, role: "unknown" }),
  ).rejects.toThrow();
  await expect(client.linkObjects({ ...link, source: stale })).rejects.toThrow(
    "revision_conflict",
  );
  await expect(
    client.linkObjects({ ...link, target: { ...doc.ref, kind: "unknown" } }),
  ).rejects.toThrow();
  for (const role of enums.role) await client.linkObjects({ ...link, role });
  for (const kind of enums.entity)
    await client.saveEntity({ ...person, ref: emptyRef(), kind });
  const saved = await client.saveCommitment(commitment);
  await client.saveCommitment(saved);
  await expect(client.saveCommitment(saved)).rejects.toThrow(
    "revision_conflict",
  );
});

function briefing(revision: number) {
  const proposal = {
    id: "p",
    revision,
    kind: "document",
    state: "pending",
    result: emptyRef(),
    claim: null,
    commitment: null,
    document: { ref: emptyRef(), title: "Plan", markdown: "text" },
  };
  const { client, documents } = createMockWorkspaceClient({
    activeRun: {
      id: "run",
      kind: "meeting_brief",
      generation: 1,
      revision: 1,
      invalidProposals: 0,
      proposals: [proposal],
    },
  });
  const decision = {
    id: "p",
    revision,
    decision: "accept",
    operationId: "one",
    edit: null,
  };
  return { client, documents, decision };
}

it("rejects stale proposal writes while allowing exact decision replay", async () => {
  const { client, documents, decision } = briefing(2);
  await expect(client.decide({ ...decision, revision: 1 })).rejects.toThrow(
    "revision_conflict",
  );
  await expect(
    client.decide({ ...decision, operationId: "" }),
  ).rejects.toThrow();
  await expect(
    client.decide({ ...decision, decision: "invalid" }),
  ).rejects.toThrow();
  expect(documents).toHaveLength(0);
  const saved = await client.decide(decision);
  await expect(client.decide(decision)).resolves.toEqual(saved);
  await expect(
    client.decide({ ...decision, operationId: "two" }),
  ).rejects.toThrow("revision_conflict");
  expect(documents).toHaveLength(1);
});

it.each(["one", "two"])(
  "serializes concurrent accepts with second operation %s",
  async (operationId) => {
    const { client, documents, decision } = briefing(1);
    const [a, b] = await Promise.allSettled([
      client.decide(decision),
      client.decide({ ...decision, operationId }),
    ]);
    expect(a.status).toBe("fulfilled");
    if (operationId === "one") expect(b).toEqual(a);
    else
      expect(b).toMatchObject({
        status: "rejected",
        reason: expect.objectContaining({
          message: expect.stringContaining("revision_conflict"),
        }),
      });
    expect(documents).toHaveLength(1);
  },
);

it("allows a failed decision to retry without saving a receipt", async () => {
  const { client, decision, documents } = briefing(1);
  vi.mocked(client.saveDocument).mockRejectedValueOnce(
    new Error("write failed"),
  );
  await expect(client.decide(decision)).rejects.toThrow("write failed");
  expect(documents).toHaveLength(0);
  await expect(client.decide(decision)).resolves.toMatchObject({
    state: "accepted",
  });
  expect(documents).toHaveLength(1);
});

it("checks current, historical, missing and deleted evidence revisions before writes", async () => {
  const { client, claims, commitments } = createMockWorkspaceClient(seed);
  const anchor = draft.evidence![0];
  const claim = { ...draft, supersedes: emptyRef(), replaceMode: "" };
  const save = (source: typeof ref) =>
    client.saveClaim({ ...claim, evidence: [{ ...anchor, source }] });
  const missing = { ...anchor, source: { ...doc.ref, revision: 2 } };
  const commitment = {
    ref: emptyRef(),
    promisorId: person.ref.id,
    promiseeId: other.ref.id,
    body: "review",
    dueAt: "",
    exchangeId: "",
    status: "agreed",
    evidence: null,
    completion: null,
  };
  const before = structuredClone(claims);
  await expect(save(missing.source)).rejects.toThrow("object_not_found");
  await expect(
    client.saveClaim({
      ...draft,
      supersedes: ref,
      evidence: [anchor, missing],
    }),
  ).rejects.toThrow("object_not_found");
  expect(claims).toEqual(before);
  await expect(
    client.saveCommitment({ ...commitment, evidence: missing }),
  ).rejects.toThrow("object_not_found");
  expect(commitments).toEqual([]);
  const saved = await client.saveCommitment({
    ...commitment,
    evidence: anchor,
  });
  await expect(
    client.saveCommitment({
      ...saved,
      status: "fulfilled",
      completion: missing,
    }),
  ).rejects.toThrow("object_not_found");
  expect(commitments).toEqual([saved]);
  expect(saved.ref.revision).toBe(1);
  expect(saved.status).toBe("agreed");
  await save(doc.ref);
  await expect(client.getDocument(doc.ref.id, 2)).rejects.toThrow(
    "object_not_found",
  );
  const next = await client.saveDocument({ ...doc, markdown: "coffee" });
  await expect(save(next.ref)).rejects.toThrow("evidence quote");
  await expect(client.getDocument(doc.ref.id, 1)).resolves.toEqual(doc);
  await save(doc.ref);
  await client.saveCommitment({
    ...saved,
    status: "fulfilled",
    completion: anchor,
  });
  await client.deleteObject(next.ref);
  await expect(save(doc.ref)).rejects.toThrow("object_not_found");
  expect(claims).toHaveLength(before.length + 2);
});

it("keeps exchange revisions and resolves recorded message evidence", async () => {
  const { client, claims } = createMockWorkspaceClient(seed);
  const save = (source: typeof ref) =>
    client.saveClaim({
      ...draft,
      supersedes: emptyRef(),
      replaceMode: "",
      evidence: [{ ...draft.evidence![0], source }],
    });
  const exchange = await client.saveExchange({
    ref: emptyRef(),
    title: "Food",
    context: "",
    occurredAt: "",
    participants: [person.ref.id],
    body: "tea",
  });
  await expect(save({ ...exchange.ref, revision: 2 })).rejects.toThrow(
    "object_not_found",
  );
  await client.saveExchange({ ...exchange, body: "coffee" });
  await save(exchange.ref);
  const msg = await client.recordConversationMessage({
    sessionId: "s",
    position: 1,
    body: "tea",
  });
  await save(msg);
  await expect(save({ ...msg, revision: 2 })).rejects.toThrow(
    "object_not_found",
  );
  await expect(save({ ...msg, id: "missing" })).rejects.toThrow(
    "object_not_found",
  );
  expect(claims).toHaveLength(3);
});

it.each(enums.entity)(
  "submits the actual entity option %s to saveEntity",
  async (kind) => {
    const { client, entities } = createMockWorkspaceClient();
    const user = userEvent.setup();
    render(
      createElement(OrganizationView, {
        workspace: client,
        params: new URLSearchParams(),
        refreshTick: 0,
        canRunAgent: false,
        onContextChange: vi.fn(),
        onTriggerBriefing: vi.fn(),
        onTriggerExtract: vi.fn(),
        onNavigate: vi.fn(),
        onMutated: vi.fn(),
      }),
    );
    await user.click(screen.getByText("+ 新建人物"));
    const select = screen.getByLabelText("类型") as HTMLSelectElement;
    expect(Array.from(select.options, (o) => o.value).sort()).toEqual(
      [...enums.entity].sort(),
    );
    await user.selectOptions(select, kind);
    await user.type(screen.getByLabelText("名称"), "Example");
    await user.click(screen.getByText("创建"));
    expect(client.saveEntity).toHaveBeenCalledWith(
      expect.objectContaining({ kind }),
    );
    expect(entities).toMatchObject([{ kind }]);
  },
);

it("checks claim and commitment write options and literal payload fields against Go", () => {
  for (const [source, id, allowed] of [
    [timeline, "claim-predicate", enums.predicate],
    [timeline, "claim-layer", enums.layer],
    [commitmentsPanel, "comm-dir", enums.direction],
    [commitmentsPanel, "comm-status", enums.commitment],
  ] as const) {
    const select = source.split('id="' + id + '"')[1].split("</select>")[0];
    const options = [...select.matchAll(/<option\b[^>]*>/g)];
    expect(options.length).toBeGreaterThan(0);
    for (const [tag] of options)
      expect(allowed, tag).toContain(tag.match(/value=["']([^"']+)["']/)?.[1]);
  }
  for (const [source, pattern, allowed] of [
    [timeline, /status:\s*"([^"]+)"/g, enums.status],
    [timeline, /openReplaceForm\(claim,\s*"([^"]+)"/g, enums.mode],
    [commitmentsPanel, /status:\s*"([^"]+)"/g, enums.commitment],
    [commitmentsPanel, /handleTransition\(c,\s*"([^"]+)"/g, enums.commitment],
    [timeline + commitmentsPanel, /stance:\s*"([^"]+)"/g, enums.stance],
    [documentsView + agentDock, /role:\s*"([^"]+)"/g, enums.role],
  ] as const) {
    const matches = [...source.matchAll(pattern)];
    expect(matches.length, pattern.source).toBeGreaterThan(0);
    for (const [, value] of matches) expect(allowed).toContain(value);
  }
});

const exchange = {
  ref: { kind: "exchange", id: "ex1", revision: 1 },
  title: "Plan",
  body: "Ada will send the guide.",
  participants: [person.ref.id, other.ref.id],
  context: "",
  occurredAt: "",
};
const anchor = {
  ...draft.evidence![0],
  source: exchange.ref,
  quote: exchange.body,
};
const extraction = {
  commitment: {
    ref: emptyRef(),
    promisorId: person.ref.id,
    promiseeId: other.ref.id,
    exchangeId: exchange.ref.id,
    body: "Send the guide",
    dueAt: "",
    status: "agreed",
    evidence: anchor,
    completion: null,
  },
  claim: {
    ...first,
    predicate: "reports_to",
    objectId: other.ref.id,
    value: "",
    evidence: [anchor],
  },
} satisfies Required<Pick<ProposalContent, "claim" | "commitment">>;

for (const kind of ["commitment", "claim"] as const) {
  const content = {
    document: null,
    claim: null,
    commitment: null,
    [kind]: extraction[kind],
  };
  const proposal = {
    ...content,
    id: "proposal",
    kind,
    state: "pending",
    result: emptyRef(),
    revision: 1,
  };
  const accept = {
    id: proposal.id,
    revision: 1,
    decision: "accept",
    operationId: "one",
    edit: null,
  };
  async function generate() {
    const ws = createMockWorkspaceClient({
      entities: [person, other],
      exchanges: [exchange],
      documents: [{ ...doc, markdown: exchange.body }],
      activeRun: {
        id: "extract",
        generation: 1,
        revision: 1,
        kind: "extract",
        invalidProposals: 0,
        proposals: [proposal],
      },
    });
    await ws.client.generate(1, "extract");
    return { ...ws, writes: kind === "claim" ? ws.claims : ws.commitments };
  }
  it(`rejects stale ${kind} sources even when the original evidence still exists`, async () => {
    const { client, writes } = await generate();
    const v2 = await client.saveExchange({
      ...exchange,
      body: exchange.body + " Changed.",
    });
    await expect(client.decide(accept)).rejects.toThrow("revision_conflict");
    const fresh = { ...anchor, source: v2.ref };
    const edit = {
      ...content,
      [kind]: {
        ...extraction[kind],
        evidence: kind === "claim" ? [fresh] : fresh,
      },
    };
    await expect(
      client.decide({ ...accept, edit, operationId: "two" }),
    ).rejects.toThrow("revision_conflict");
    expect(writes).toHaveLength(0);
    expect(await client.listActiveProposals()).toEqual([proposal]);
    if (kind === "claim") await client.saveClaim(extraction.claim);
    else await client.saveCommitment(extraction.commitment);
    expect(writes).toHaveLength(1);
  });
  it(`validates edited ${kind} evidence before writing and retries without a receipt`, async () => {
    const { client, writes } = await generate();
    const wrongSource = { ...anchor, source: doc.ref };
    for (const evidence of [
      null,
      kind === "claim" ? [wrongSource] : wrongSource,
    ]) {
      const edit = { ...content, [kind]: { ...extraction[kind], evidence } };
      await expect(client.decide({ ...accept, edit })).rejects.toThrow(
        /evidence/,
      );
      expect(writes).toHaveLength(0);
      expect(await client.listActiveProposals()).toEqual([proposal]);
    }
    await expect(
      client.decide({
        ...accept,
        edit: { claim: null, commitment: null, document: null },
      }),
    ).rejects.toThrow(/evidence/);
    const accepted = await client.decide(accept);
    expect(accepted.state).toBe("accepted");
    await client.saveExchange({ ...exchange, body: "Changed." });
    await expect(client.decide(accept)).resolves.toEqual(accepted);
    expect(writes).toHaveLength(1);
  });
  it(`preserves the applied ${kind} edit on replay`, async () => {
    const { client, writes } = await generate();
    const changed =
      kind === "claim" ? { layer: "observation" } : { body: "Revised" };
    const edit = { ...content, [kind]: { ...extraction[kind], ...changed } };
    const request = { ...accept, edit };
    const saved = await client.decide(request);
    expect(saved[kind]).toMatchObject(changed);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject(changed);
    await expect(client.decide(request)).resolves.toEqual(saved);
    expect(writes).toHaveLength(1);
  });
  it(`checks the pinned document for restored ${kind} proposals`, async () => {
    const evidence = { ...anchor, source: doc.ref, quote: doc.markdown };
    const item =
      kind === "claim"
        ? { claim: { ...extraction.claim, evidence: [evidence] } }
        : {
            commitment: { ...extraction.commitment, exchangeId: "", evidence },
          };
    const restored = { ...proposal, ...item };
    const ws = createMockWorkspaceClient({
      entities: [person, other],
      documents: [doc],
      activeRun: {
        id: "restore",
        generation: 1,
        revision: 1,
        kind: "extract",
        invalidProposals: 0,
        proposals: [restored],
      },
    });
    await ws.client.deleteObject(doc.ref);
    await expect(ws.client.decide(accept)).rejects.toThrow("revision_conflict");
    expect(await ws.client.listActiveProposals()).toEqual([restored]);
    expect(ws.commitments).toHaveLength(0);
    expect(ws.claims).toHaveLength(0);
  });
  it(`rechecks entity revisions for ${kind} proposals`, async () => {
    const { client, writes } = await generate();
    await client.saveEntity({ ...person, name: "Changed" });
    await expect(client.decide(accept)).rejects.toThrow("revision_conflict");
    expect(writes).toHaveLength(0);
    expect(await client.listActiveProposals()).toEqual([proposal]);
  });
}

it("enforces Go modelconfig validation and tri-state supportsVision key preservation in mockWorkspaceClient", async () => {
  const { client } = createMockWorkspaceClient();

  const saved = await client.setModelConfig({
    provider: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1/",
    model: "deepseek-flash",
    apiKey: "sk-legacy-secret",
    clearKey: false,
  });
  expect(saved.baseUrl).toBe("https://api.deepseek.com/v1");
  expect(saved.hasKey).toBe(true);
  expect("supportsVision" in saved).toBe(false);

  // Toggle supportsVision: true -> false -> null (auto) with empty apiKey preserves saved key
  const enabled = await client.setModelConfig({
    provider: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-flash",
    supportsVision: true,
    apiKey: "",
    clearKey: false,
  });
  expect(enabled.hasKey).toBe(true);
  expect(enabled.supportsVision).toBe(true);

  const disabled = await client.setModelConfig({
    provider: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-flash",
    supportsVision: false,
    apiKey: "",
    clearKey: false,
  });
  expect(disabled.hasKey).toBe(true);
  expect(disabled.supportsVision).toBe(false);

  const auto = await client.setModelConfig({
    provider: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-flash",
    supportsVision: null,
    apiKey: "",
    clearKey: false,
  });
  expect(auto.hasKey).toBe(true);
  expect("supportsVision" in auto).toBe(false);
  expect(await client.getModelConfig()).toEqual(auto);

  // Changing endpoint or provider with empty apiKey must be rejected
  await expect(
    client.setModelConfig({
      provider: "openai-compatible",
      baseUrl: "https://other.example.com/v1",
      model: "deepseek-flash",
      supportsVision: true,
      apiKey: "",
      clearKey: false,
    }),
  ).rejects.toThrow("re-enter the API key");

  await expect(
    client.testModelConfig({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      apiKey: "",
      clearKey: false,
    }),
  ).rejects.toThrow("re-enter the API key");

  // Strict validation matches Go modelconfig.normalize / TestModelConfig
  await expect(
    client.testModelConfig({
      provider: "openai-compatible",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-flash",
      apiKey: "",
      clearKey: true,
    }),
  ).rejects.toThrow("enter an API key to test the connection");

  for (const invalid of [
    {
      provider: "anthropic",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-flash",
      apiKey: "sk-1",
      clearKey: false,
    },
    {
      provider: "openai-compatible",
      baseUrl: "http://example.com/v1",
      model: "deepseek-flash",
      apiKey: "sk-1",
      clearKey: false,
    },
    {
      provider: "openai-compatible",
      baseUrl: "https://user:pass@api.deepseek.com/v1",
      model: "deepseek-flash",
      apiKey: "sk-1",
      clearKey: false,
    },
    {
      provider: "openai-compatible",
      baseUrl: "https://api.deepseek.com/v1?x=1",
      model: "deepseek-flash",
      apiKey: "sk-1",
      clearKey: false,
    },
    {
      provider: "openai-compatible",
      baseUrl: "https://api.deepseek.com/v1",
      model: "   ",
      apiKey: "sk-1",
      clearKey: false,
    },
    {
      provider: "openai-compatible",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-flash",
      apiKey: "sk invalid key",
      clearKey: false,
    },
  ]) {
    await expect(client.setModelConfig(invalid)).rejects.toThrow();
  }

  expect(
    normalizeModelSettings({
      provider: "openai",
      baseUrl: "",
      model: "gpt-4o-mini",
      supportsVision: null,
      apiKey: "",
      clearKey: false,
    }),
  ).toEqual({
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    apiKey: "",
    clearKey: false,
  });
});

it("enforces UTF-8 byte limits for model (256B) and baseUrl (1024B) across save/test without mutating state on rejection", async () => {
  const { client } = createMockWorkspaceClient();
  const baseUrl = "https://api.deepseek.com/v1";

  // 85 CJK chars = 255 UTF-8 bytes (accepted); 86 CJK chars = 258 UTF-8 bytes (rejected)
  const model85 = "中".repeat(85);
  const model86 = "中".repeat(86);
  const model256 = `${model85}a`;
  const model257 = `${model85}ab`;

  const saved85 = await client.setModelConfig({
    provider: "openai-compatible",
    baseUrl,
    model: model85,
    supportsVision: true,
    apiKey: "sk-utf8-key",
    clearKey: false,
  });
  expect(saved85.model).toBe(model85);
  expect(saved85.hasKey).toBe(true);
  expect(saved85.supportsVision).toBe(true);

  await expect(
    client.testModelConfig({
      provider: "openai-compatible",
      baseUrl,
      model: model85,
      supportsVision: true,
      apiKey: "",
      clearKey: false,
    }),
  ).resolves.toBeUndefined();

  // Exact 256-byte model succeeds; 257-byte and 86-CJK (258-byte) reject and leave state untouched
  const saved256 = await client.setModelConfig({
    provider: "openai-compatible",
    baseUrl,
    model: model256,
    supportsVision: true,
    apiKey: "",
    clearKey: false,
  });
  expect(saved256.model).toBe(model256);

  for (const oversizedModel of [model86, model257]) {
    await expect(
      client.setModelConfig({
        provider: "openai-compatible",
        baseUrl,
        model: oversizedModel,
        supportsVision: false,
        apiKey: "",
        clearKey: false,
      }),
    ).rejects.toThrow("enter a model ID");
    await expect(
      client.testModelConfig({
        provider: "openai-compatible",
        baseUrl,
        model: oversizedModel,
        supportsVision: false,
        apiKey: "",
        clearKey: false,
      }),
    ).rejects.toThrow("enter a model ID");
    expect(await client.getModelConfig()).toEqual(saved256);
  }

  // Multi-byte URL boundary: prefix (20B) + 334 * "中" (1002B) + "ab" (2B) = 1024B (accepted)
  // vs prefix (20B) + 335 * "中" (1005B) = 1025B (rejected, JS .length is only 355)
  const urlPrefix = "https://example.com/";
  const url1024 = `${urlPrefix}${"中".repeat(334)}ab`;
  const url1025 = `${urlPrefix}${"中".repeat(335)}`;
  expect(new TextEncoder().encode(url1024).length).toBe(1024);
  expect(new TextEncoder().encode(url1025).length).toBe(1025);
  expect(url1025.length).toBeLessThan(1024);

  const savedUrl1024 = await client.setModelConfig({
    provider: "openai-compatible",
    baseUrl: url1024,
    model: model85,
    supportsVision: true,
    apiKey: "sk-utf8-key",
    clearKey: false,
  });
  expect(savedUrl1024.baseUrl).toBe(url1024);

  await expect(
    client.testModelConfig({
      provider: "openai-compatible",
      baseUrl: url1024,
      model: model85,
      supportsVision: true,
      apiKey: "",
      clearKey: false,
    }),
  ).resolves.toBeUndefined();

  await expect(
    client.setModelConfig({
      provider: "openai-compatible",
      baseUrl: url1025,
      model: model85,
      supportsVision: false,
      apiKey: "sk-utf8-key",
      clearKey: false,
    }),
  ).rejects.toThrow("enter a base URL without credentials, query or fragment");

  await expect(
    client.testModelConfig({
      provider: "openai-compatible",
      baseUrl: url1025,
      model: model85,
      supportsVision: false,
      apiKey: "sk-utf8-key",
      clearKey: false,
    }),
  ).rejects.toThrow("enter a base URL without credentials, query or fragment");

  expect(await client.getModelConfig()).toEqual(savedUrl1024);
});
