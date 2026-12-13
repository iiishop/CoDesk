import { byteRangeToCharRange } from "../services/workspaceClient";

// Go offsets count UTF-8 bytes. CM uses UTF-16 positions with a single LF.
export function sourceRange(text: string, start: number, end: number) {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start
  )
    return;
  const range = byteRangeToCharRange(text, start, end);
  const encoder = new TextEncoder();
  const before = text.slice(0, range.start);
  const through = text.slice(0, range.end);
  if (
    encoder.encode(before).length !== start ||
    encoder.encode(through).length !== end
  )
    return;
  const from = before.replaceAll("\r\n", "\n").length;
  const to = through.replaceAll("\r\n", "\n").length;
  if (from < to) return { from, to };
}
