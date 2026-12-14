import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { cycleTab } from "./cycleTab";

export function dismissOnEscape(close: () => void) {
  return (event: ReactKeyboardEvent) => {
    if (
      event.key === "Escape" &&
      !event.nativeEvent.isComposing &&
      !event.defaultPrevented
    ) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };
}

export function dockOrDialogActive() {
  return !!document.querySelector(
    ".cd-dock-anchor [data-active-layer], .cd-dock-anchor[data-active-layer], dialog[open]",
  );
}

type Layer = { panel: HTMLElement; veil: HTMLElement };
const layers: Layer[] = [];
const locked = new Set<HTMLElement>();

// Only lock siblings along the active path. A child may be a portal or a
// descendant of the previous panel. Never unlock an existing application lock.
function syncStack() {
  for (const node of locked) node.inert = false;
  locked.clear();
  const top = layers.at(-1);
  for (const layer of layers) {
    layer.veil.hidden = layer !== top;
    layer.panel.toggleAttribute("data-active-layer", layer === top);
  }
  if (!top) return;
  let node = top.panel;
  while (node.parentElement) {
    for (const sibling of node.parentElement.children) {
      if (
        sibling instanceof HTMLElement &&
        sibling !== node &&
        sibling !== top.veil &&
        !sibling.inert &&
        !sibling.matches("dialog, script, style")
      ) {
        sibling.inert = true;
        locked.add(sibling);
      }
    }
    node = node.parentElement;
  }
}

function elevate(node: HTMLElement) {
  if (!node.showPopover) return;
  node.popover = "manual";
  node.showPopover();
}

function release(node: HTMLElement) {
  if (!node.hasAttribute("popover")) return;
  if (node.isConnected) node.hidePopover();
  node.removeAttribute("popover");
}

// The top layer escapes transformed and clipped ancestors without moving
// React-owned nodes. Always promote the pair, including the canvas dock:
// its column can form a stacking context below a body-level veil.
export function openLayer(panel: HTMLElement, existingVeil?: HTMLElement, trigger?: HTMLElement | null) {
  const dock = panel.matches(".cd-dock-anchor");
  const composer = panel.matches(".cd-composer");
  const previous = trigger ?? (panel.matches(".cd-chat-consent")
    ? (panel.parentElement?.querySelector(".cd-dock-input") ?? document.activeElement)
    : document.activeElement);
  const veil = existingVeil ?? document.createElement("div");
  if (!existingVeil) document.body.append(veil);
  const layer = { panel, veil };
  layers.push(layer);
  veil.classList.add("cd-layer-veil");
  panel.classList.add("cd-layer");
  syncStack();
  elevate(veil);
  elevate(panel);
  const column = panel.closest(".cd-main-column");
  const align = () => {
    if (!column) return;
    const rect = column.getBoundingClientRect();
    panel.style.setProperty(
      "--column-center",
      rect.left + rect.width / 2 + "px",
    );
    panel.style.setProperty("--column-width", rect.width + "px");
    if (dock) {
      panel.style.setProperty("--column-height", rect.height + "px");
      panel.style.setProperty("--column-bottom", window.innerHeight - rect.bottom + "px");
    }
  };
  const observer =
    (dock || composer) && column && typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(align)
      : null;
  if ((dock || composer) && column) {
    align();
    observer?.observe(column);
  }
  const trap = (event: KeyboardEvent) => {
    if (layers.at(-1) === layer && !event.defaultPrevented)
      cycleTab(panel, event);
  };
  // Prevent the browser from blurring the panel before Escape is delivered.
  // Leave click intact for menus and drawers that dismiss on the veil.
  const keepFocus = (event: MouseEvent) => {
    if (layers.at(-1) === layer && event.target === veil) event.preventDefault();
  };
  veil.addEventListener("mousedown", keepFocus);
  panel.addEventListener("keydown", trap);
  if (!panel.contains(document.activeElement)) {
    panel
      .querySelector<HTMLElement>(
        dock || composer
          ? ".cd-dock-input"
          : '[aria-current="page"], input[type=search], [tabindex="-1"]',
      )
      ?.focus({ preventScroll: true });
    if (!panel.contains(document.activeElement))
      panel
        .querySelector<HTMLElement>("button:enabled, input:enabled")
        ?.focus({ preventScroll: true });
  }
  return () => {
    const active = layers.at(-1) === layer;
    observer?.disconnect();
    layers.splice(layers.indexOf(layer), 1);
    veil.removeEventListener("mousedown", keepFocus);
    panel.removeEventListener("keydown", trap);
    release(panel);
    release(veil);
    if (!existingVeil) veil.remove();
    else veil.classList.remove("cd-layer-veil");
    panel.classList.remove("cd-layer", "cd-menu-layer");
    panel.removeAttribute("data-active-layer");
    syncStack();
    if (
      active &&
      !existingVeil &&
      previous instanceof HTMLElement &&
      previous.isConnected &&
      !panel.contains(previous)
    )
      previous.focus({ preventScroll: true });
  };
}

export function modalLayer(panel: HTMLElement | null) {
  if (panel) return openLayer(panel);
}

export function menuLayer(panel: HTMLElement | null) {
  if (!panel) return;
  const rect = panel.getBoundingClientRect();
  panel.classList.add("cd-menu-layer");
  panel.style.setProperty("--menu-width", panel.offsetWidth + "px");
  panel.style.setProperty("--menu-height", panel.offsetHeight + "px");
  panel.style.setProperty("--menu-x", rect.left + "px");
  panel.style.setProperty("--menu-y", rect.top + "px");
  const close = openLayer(panel);
  const veil = layers.at(-1)!.veil;
  const dismiss = () =>
    panel.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  veil.addEventListener("click", dismiss);

  return () => {
    veil.removeEventListener("click", dismiss);
    close();
  };
}

export function historyLayer(panel: HTMLElement | null) {
  if (!panel) return;
  let close: (() => void) | undefined;
  const resize = () => {
    if (window.innerWidth <= 1160) close ??= openLayer(panel);
    else {
      close?.();
      close = undefined;
    }
  };
  resize();
  window.addEventListener("resize", resize);
  return () => {
    window.removeEventListener("resize", resize);
    close?.();
  };
}
