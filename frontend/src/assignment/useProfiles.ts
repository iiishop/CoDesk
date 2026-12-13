import { useEffect, useState } from "react";
import { identity, type Entity, type Props, type Profiles } from "./model";

const empty: Profiles = new Map();

// Resolve display labels from the current catalog only. Neither a new revision
// nor a preview may inherit names from an earlier, possibly revoked read.
export function useProfiles(
  workspace: Props["workspace"],
  snapshot: object | undefined,
  preview = false,
) {
  const [read, setRead] = useState<{
    workspace: Props["workspace"];
    snapshot: object;
    preview: boolean;
    profiles: Profiles;
  }>();
  useEffect(() => {
    if (!snapshot) return;
    let live = true;
    function accept(entities: Entity[]) {
      if (live && snapshot)
        setRead({
          workspace,
          snapshot,
          preview,
          profiles: new Map(
            entities
              .filter((e) => !e.redirectTo && e.kind !== "topic")
              .map((e) => [
                e.ref.id,
                { revision: e.ref.revision, label: identity(e) },
              ]),
          ),
        });
    }
    workspace.listEntities("").then(accept, () => accept([]));
    return () => {
      live = false;
    };
  }, [workspace, snapshot, preview]);
  return read?.workspace === workspace &&
    read.snapshot === snapshot &&
    read.preview === preview
    ? read.profiles
    : empty;
}
