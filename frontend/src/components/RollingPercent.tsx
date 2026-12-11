interface RollingPercentProps {
  percent: number | null;
}

export function RollingPercent({ percent }: RollingPercentProps) {
  if (percent === null) {
    return <span className="cd-rolling-percent">计算中…</span>;
  }

  const chars = String(percent).split("");

  return (
    <span className="cd-rolling-percent" aria-label={`${percent}%`}>
      {chars.map((char, index) => (
        <span
          key={`${chars.length - index}-${char}`}
          className="cd-rolling-digit"
        >
          {char}
        </span>
      ))}
      <span>%</span>
    </span>
  );
}
