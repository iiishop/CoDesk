import { Roster } from "./Roster";
import { useState } from "react";

export type Option = {
  key: string;
  label: string;
  detail?: string;
  members?: { key: string; label: string }[];
};

type Props = {
  title: string;
  options: Option[];
  values: string[];
  onChange: (next: string[]) => void;
  unchecked?: string;
  filter?: { query: string; setQuery: (value: string) => void };
};

export function Choices({
  title,
  options,
  values,
  onChange,
  unchecked,
  filter,
}: Props) {
  const [local, setLocal] = useState("");
  const { query, setQuery } = filter ?? { query: local, setQuery: setLocal };
  const searchable = options.length > 8;
  const shown = filterOptions(options, query);
  return (
    <fieldset>
      <legend>{title}</legend>
      {searchable && (
        <input
          type="search"
          name="filter"
          autoComplete="off"
          aria-label={"筛选" + title}
          placeholder="按名称筛选…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}
      {!shown.length && (
        <small>{options.length ? "没有匹配项" : "暂无可选项"}</small>
      )}
      <div className="access-list">
        {shown.map(({ key, label, detail, members }) => {
          const checked = values.includes(key);
          return (
            <label key={key} className="access-row">
              <input
                type="checkbox"
                checked={checked}
                onChange={() =>
                  onChange(
                    checked
                      ? values.filter((v) => v !== key)
                      : [...values, key],
                  )
                }
              />
              <span>
                {label}
                {detail && <small>{detail}</small>}
                {!!members?.length && (
                  <Roster title={label + "的当前成员"} entries={members} />
                )}
              </span>
              {unchecked && (
                <small className="access-pill">
                  {checked ? "纳入" : unchecked}
                </small>
              )}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

export function filterOptions(options: Option[], query: string) {
  return options.length > 8 && query.trim()
    ? options.filter(({ label, detail, members }) =>
        [label, detail, ...(members?.map((m) => m.label) ?? [])].some((value) =>
          value?.toLowerCase().includes(query.trim().toLowerCase()),
        ),
      )
    : options;
}
