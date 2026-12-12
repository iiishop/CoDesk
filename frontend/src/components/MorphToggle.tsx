interface MorphToggleProps {
  id: string;
  name: string;
  checked: boolean;
  disabled?: boolean;
  label: string;
  hideLabel?: boolean;
  onChange: (checked: boolean) => void;
}

export function MorphToggle({
  id,
  name,
  checked,
  disabled = false,
  label,
  hideLabel = false,
  onChange,
}: MorphToggleProps) {
  return (
    <label
      htmlFor={id}
      className={`cd-toggle ${disabled ? "cd-toggle--disabled" : ""}`}
    >
      <span className="cd-toggle-track">
        <input
          id={id}
          name={name}
          type="checkbox"
          className="cd-toggle-input"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span className="cd-toggle-thumb" aria-hidden="true" />
      </span>
      <span className={hideLabel ? "cd-sr-only" : undefined}>{label}</span>
    </label>
  );
}
