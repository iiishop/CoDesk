import { useEffect, useRef, useState } from "react";
import { CheckStrokeIcon, CopyIcon } from "./Icons";

interface CopyButtonProps {
  value: string;
  label: string;
}

export function CopyButton({ value, label }: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = () => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
    }
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(value).catch(() => undefined);
    }
    setCopied(true);
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = undefined;
    }, 1500);
  };

  return (
    <span className="cd-copy-wrap">
      <span
        className={`cd-copy-tip ${copied ? "cd-copy-tip--visible" : ""}`}
        aria-live="polite"
      >
        {copied ? "已复制" : ""}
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
