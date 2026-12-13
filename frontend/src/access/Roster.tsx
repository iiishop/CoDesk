import type { Catalog } from "./catalog";

type Entry = { key: string; label: string; detail?: string; members?: Entry[] };

// Keep host labels intact, including punctuation that could also separate names.
export function Roster({
  title,
  entries,
}: {
  title: string;
  entries: Entry[];
}) {
  return (
    <span role="list" aria-label={title} className="access-roster">
      {entries.map(({ key, label, detail, members }) => (
        <span role="listitem" key={key} aria-label={label}>
          <bdi translate="no">{label}</bdi>
          {detail && <> · {detail}</>}
          {!!members?.length && (
            <Roster title={label + "的当前成员"} entries={members} />
          )}
        </span>
      ))}
    </span>
  );
}

export function People({
  data,
  title,
  ids,
  owner = false,
}: {
  data: Catalog;
  title: string;
  ids: string[] | null;
  owner?: boolean;
}) {
  if (!ids?.length) return <>仅本人</>;
  return (
    <>
      {owner && "我、"}
      <Roster
        title={title}
        entries={ids.map((key) => ({
          key,
          label: data.names.get(key) ?? "待核对人员",
        }))}
      />
    </>
  );
}
