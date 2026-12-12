/// <reference types="vite/client" />
import { expect, it } from "vitest";
import { emptyRef } from "../services/workspaceClient";
import labels from "../views/organization/orgLabels.ts?raw";
import { createMockWorkspaceClient } from "./mockWorkspaceClient";
import contract from "./workspaceContract.json";

const { enums, first, steps } = contract;
const ref = { kind: "claim", id: "claim-1", revision: 1 };
const person = {
  ref: { ...ref, kind: "entity", id: first.subjectId },
  kind: "person",
  name: "Ada",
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

it("rejects stale proposal writes while allowing exact decision replay", async () => {
  const proposal = {
    id: "p",
    revision: 2,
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
    revision: 2,
    decision: "accept",
    operationId: "one",
    edit: null,
  };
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
