// GTK can report Shift+Tab as key=Unidentified, code=Tab.
export function cycleTab(panel: HTMLElement, event: KeyboardEvent) {
  if (event.key !== "Tab" && event.code !== "Tab") return;
  const stops = Array.from(
    panel.querySelectorAll<HTMLElement>(
      "button:enabled, input:enabled, select:enabled, summary, a[href], [tabindex]",
    ),
  ).filter((el) => el.tabIndex >= 0 && el.getClientRects().length);
  const first = stops[0];
  const last = stops.at(-1);
  if (
    document.activeElement === (event.shiftKey ? first : last) ||
    !stops.some((el) => el === document.activeElement)
  ) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }
}
