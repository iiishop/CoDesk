import { useEffect, useRef, useState } from "react";
import { CheckStrokeIcon, CopyIcon } from "./Icons";

interface CopyButtonProps {
  value: string;
  label: string;
  target?: React.RefObject<HTMLElement | null>;
}

export function CopyButton({ value, label, target }: CopyButtonProps) {
  const [message, setMessage] = useState("");
  const copied = message === "已复制";
  const sequence = useRef(0);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    setMessage("");
    return () => {
      sequence.current++;
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, [value]);

  const handleCopy = async () => {
    const request = ++sequence.current;
    window.clearTimeout(timerRef.current);
    setMessage("");
    try {
      await navigator.clipboard.writeText(value);
      if (request !== sequence.current) return;
      setMessage("已复制");
    } catch {
      if (request !== sequence.current) return;
      if (target?.current)
        window.getSelection()?.selectAllChildren(target.current);
      setMessage("请手动复制");
    }
    timerRef.current = window.setTimeout(() => setMessage(""), 1500);
  };

  return (
    <span className="cd-copy-wrap">
      <span
        className={`cd-copy-tip ${message ? "cd-copy-tip--visible" : ""}`}
        aria-live="polite"
      >
        {message}
      </span>
      <button
        type="button"
        className={`cd-copy-btn ${copied ? "cd-copy-btn--copied" : ""}`}
        aria-label={label}
        onClick={handleCopy}
      >
        <span className="cd-copy-icon">
          {copied ? <CheckStrokeIcon size={14} /> : <CopyIcon size={14} />}
        </span>
      </button>
    </span>
  );
}
