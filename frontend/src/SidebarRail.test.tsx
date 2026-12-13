import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Status } from "../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import { ShellLayout } from "./components/ShellLayout";
import { deriveRuntimeViewModel } from "./state/formatters";
import {
  SIDEBAR_COLLAPSED_STORAGE_KEY,
  SIDEBAR_COLLAPSED_WIDTH,
  SIDEBAR_EXPANDED_WIDTH,
  SIDEBAR_SPRING_CONFIG,
  stepSpring,
} from "./state/sidebarSpring";

function createTestStatus(overrides: Partial<Status> = {}): Status {
  return {
    version: "0.1.2",
    os: "darwin",
    architecture: "arm64",
    sqliteHealthy: true,
    fts5Healthy: true,
    storageError: "",
    node: { state: "ready", path: "/usr/bin/node", version: "22.0.0", source: "system" },
    nodeInstall: { phase: "idle", receivedBytes: 0, totalBytes: 0, message: "" },
    piState: "ready",
    piError: "",
    downloadLanes: 8,
    previewUpdates: false,
    update: {
      phase: "idle",
      release: null,
      receivedBytes: 0,
      totalBytes: 0,
      message: "",
    },
    lastInstall: "",
    ...overrides,
  };
}

function mockMatchMedia(queries: Record<string, boolean>) {
  const state: Record<string, boolean> = { ...queries };
  const listeners = new Map<string, Set<(e: MediaQueryListEvent) => void>>();
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn((query: string) => {
      if (!listeners.has(query)) {
        listeners.set(query, new Set());
      }
      return {
        get matches() {
          return Boolean(state[query]);
        },
        media: query,
        onchange: null,
        addEventListener: (_: string, cb: (e: MediaQueryListEvent) => void) => {
          listeners.get(query)?.add(cb);
        },
        removeEventListener: (_: string, cb: (e: MediaQueryListEvent) => void) => {
          listeners.get(query)?.delete(cb);
        },
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });
  return {
    setMatch(query: string, matches: boolean) {
      state[query] = matches;
      const event = { matches, media: query } as MediaQueryListEvent;
      for (const cb of listeners.get(query) ?? []) {
        cb(event);
      }
    },
  };
}

function renderShell(children?: React.ReactNode, statusOverrides: Partial<Status> = {}) {
  const status = createTestStatus(statusOverrides);
  const viewModel = deriveRuntimeViewModel(status);
  const onNavigate = vi.fn();
  return render(
    <ShellLayout
      route="workspace"
      onNavigate={onNavigate}
      status={status}
      viewModel={viewModel}
      modelStatus={null}
      workbenchCount={3}
    >
      {children ?? <div>工作区内容</div>}
    </ShellLayout>,
  );
}

describe("Sidebar icon rail (DEA-731 / KitesMotion #27)", () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    window.localStorage.clear();
    mockMatchMedia({ "(prefers-reduced-motion: reduce)": false });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: originalMatchMedia,
    });
  });

  it("uses stiffness 420 / damping 36 spring physics and converges smoothly when interrupted", () => {
    expect(SIDEBAR_SPRING_CONFIG).toEqual({
      stiffness: 420,
      damping: 36,
      mass: 1,
    });

    // Advance partway from 240 -> 64
    let state = { position: SIDEBAR_EXPANDED_WIDTH, velocity: 0 };
    for (let i = 0; i < 6; i += 1) {
      const next = stepSpring(state, SIDEBAR_COLLAPSED_WIDTH, 1 / 60);
      state = { position: next.position, velocity: next.velocity };
    }
    expect(state.position).toBeLessThan(SIDEBAR_EXPANDED_WIDTH);
    expect(state.position).toBeGreaterThan(SIDEBAR_COLLAPSED_WIDTH);
    expect(state.velocity).toBeLessThan(0);

    // Interrupt mid-flight back to 240px and verify convergence
    const interruptedPos = state.position;
    let settled = false;
    for (let i = 0; i < 120; i += 1) {
      const next = stepSpring(state, SIDEBAR_EXPANDED_WIDTH, 1 / 60);
      state = { position: next.position, velocity: next.velocity };
      if (next.settled) {
        settled = true;
        break;
      }
    }
    expect(settled).toBe(true);
    expect(state.position).toBe(SIDEBAR_EXPANDED_WIDTH);
    expect(interruptedPos).not.toBe(SIDEBAR_EXPANDED_WIDTH);
  });

  it("toggles between 240px expanded and 64px collapsed icon rail with aria-expanded and tooltips", async () => {
    const user = userEvent.setup();
    renderShell();

    const sidebar = screen.getByLabelText("工作空间导航");
    const toggleBtn = screen.getByRole("button", { name: "收起导航栏 (⌘B)" });

    expect(sidebar).toHaveAttribute("data-collapsed", "false");
    expect(sidebar.style.width).toBe(`${SIDEBAR_EXPANDED_WIDTH}px`);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    expect(toggleBtn).toHaveAttribute("aria-controls", "cd-sidebar-nav");

    // Collapse
    await user.click(toggleBtn);
    expect(sidebar).toHaveAttribute("data-collapsed", "true");
    expect(sidebar).toHaveClass("cd-sidebar--collapsed");
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    expect(toggleBtn).toHaveAttribute("aria-label", "展开导航栏 (⌘B)");

    // Nav links retain accessible names and render tooltip text
    const canvasLink = screen.getByRole("link", { name: "画布" });
    expect(canvasLink.querySelector(".cd-nav-tooltip")?.textContent).toBe("画布");

    // Expand back
    await user.click(toggleBtn);
    expect(sidebar).toHaveAttribute("data-collapsed", "false");
    expect(sidebar).not.toHaveClass("cd-sidebar--collapsed");
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
  });

  it("persists collapsed state in localStorage across remounts", async () => {
    const user = userEvent.setup();
    const { unmount } = renderShell();

    await user.click(screen.getByRole("button", { name: "收起导航栏 (⌘B)" }));
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBe("1");

    unmount();
    renderShell();

    const sidebar = screen.getByLabelText("工作空间导航");
    const toggleBtn = screen.getByRole("button", { name: "展开导航栏 (⌘B)" });
    expect(sidebar).toHaveAttribute("data-collapsed", "true");
    expect(sidebar.style.width).toBe(`${SIDEBAR_COLLAPSED_WIDTH}px`);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
  });

  it("supports Cmd/Ctrl+B (skipping editable fields) and Cmd/Ctrl+\\", () => {
    renderShell(
      <div>
        <input aria-label="测试输入框" />
        <textarea aria-label="测试文本域" />
        <div role="textbox" aria-label="富文本区" contentEditable suppressContentEditableWarning />
      </div>,
    );

    const sidebar = screen.getByLabelText("工作空间导航");
    expect(sidebar).toHaveAttribute("data-collapsed", "false");

    // Cmd+B on window collapses
    fireEvent.keyDown(window, { key: "b", metaKey: true });
    expect(sidebar).toHaveAttribute("data-collapsed", "true");

    // Ctrl+B on window expands
    fireEvent.keyDown(window, { key: "B", ctrlKey: true });
    expect(sidebar).toHaveAttribute("data-collapsed", "false");

    // Cmd+B inside input, textarea, contenteditable must NOT toggle
    const input = screen.getByLabelText("测试输入框");
    fireEvent.keyDown(input, { key: "b", metaKey: true, bubbles: true });
    expect(sidebar).toHaveAttribute("data-collapsed", "false");

    const textarea = screen.getByLabelText("测试文本域");
    fireEvent.keyDown(textarea, { key: "b", ctrlKey: true, bubbles: true });
    expect(sidebar).toHaveAttribute("data-collapsed", "false");

    const editable = screen.getByLabelText("富文本区");
    fireEvent.keyDown(editable, { key: "b", metaKey: true, bubbles: true });
    expect(sidebar).toHaveAttribute("data-collapsed", "false");

    // Cmd+\ toggles even from an editable field
    fireEvent.keyDown(input, { key: "\\", code: "Backslash", metaKey: true, bubbles: true });
    expect(sidebar).toHaveAttribute("data-collapsed", "true");

    // Ctrl+\ expands back
    fireEvent.keyDown(window, { key: "\\", code: "Backslash", ctrlKey: true });
    expect(sidebar).toHaveAttribute("data-collapsed", "false");
  });

  it("interrupts spring animation smoothly on rapid repeated toggles without jumping", () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    let now = 0;

    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      callbacks.delete(id);
    });

    const flushFrame = () => {
      now += 16.67;
      const pending = Array.from(callbacks.entries());
      callbacks.clear();
      for (const [, cb] of pending) {
        cb(now);
      }
    };

    renderShell();
    const sidebar = screen.getByLabelText("工作空间导航");
    const toggleBtn = screen.getByRole("button", { name: "收起导航栏 (⌘B)" });

    // Start collapsing
    fireEvent.click(toggleBtn);
    act(() => {
      flushFrame();
      flushFrame();
      flushFrame();
    });
    const midWidth = Number.parseFloat(sidebar.style.width);
    expect(midWidth).toBeLessThan(SIDEBAR_EXPANDED_WIDTH);
    expect(midWidth).toBeGreaterThan(SIDEBAR_COLLAPSED_WIDTH);

    // Rapidly interrupt back to expanded before settling
    fireEvent.click(toggleBtn);
    expect(Number.parseFloat(sidebar.style.width)).toBeCloseTo(midWidth, 1);

    // Run to rest
    act(() => {
      for (let i = 0; i < 80 && callbacks.size > 0; i += 1) {
        flushFrame();
      }
    });
    expect(sidebar.style.width).toBe(`${SIDEBAR_EXPANDED_WIDTH}px`);
  });

  it("respects prefers-reduced-motion by snapping width immediately without rAF animation", async () => {
    mockMatchMedia({ "(prefers-reduced-motion: reduce)": true });
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");
    const user = userEvent.setup();

    renderShell();
    const sidebar = screen.getByLabelText("工作空间导航");
    expect(sidebar).toHaveAttribute("data-reduced-motion", "true");

    await user.click(screen.getByRole("button", { name: "收起导航栏 (⌘B)" }));
    expect(sidebar.style.width).toBe(`${SIDEBAR_COLLAPSED_WIDTH}px`);
    expect(rafSpy).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "展开导航栏 (⌘B)" }));
    expect(sidebar.style.width).toBe(`${SIDEBAR_EXPANDED_WIDTH}px`);
    expect(rafSpy).not.toHaveBeenCalled();
  });

  it("adapts toggle shortcut hint to Ctrl+B on non-macOS platforms", () => {
    renderShell(undefined, { os: "windows", architecture: "amd64" });
    const toggleBtn = screen.getByRole("button", { name: "收起导航栏 (Ctrl+B)" });
    expect(toggleBtn).toHaveAttribute("title", "收起导航栏 (Ctrl+B)");
    expect(toggleBtn.querySelector(".cd-nav-tooltip")?.textContent).toBe(
      "展开导航栏 · Ctrl+B",
    );
  });

  it("clears inline width at <=639px and restores expanded or collapsed desktop preference across 639/640px", async () => {
    const media = mockMatchMedia({
      "(prefers-reduced-motion: reduce)": true,
      "(max-width: 639px)": false,
    });
    const user = userEvent.setup();

    renderShell();
    const sidebar = screen.getByLabelText("工作空间导航");
    expect(sidebar.style.width).toBe(`${SIDEBAR_EXPANDED_WIDTH}px`);

    // Shrink expanded desktop -> narrow <=639px -> back to desktop >=640px
    act(() => {
      media.setMatch("(max-width: 639px)", true);
    });
    expect(sidebar.style.width).toBe("");

    act(() => {
      media.setMatch("(max-width: 639px)", false);
    });
    expect(sidebar.style.width).toBe(`${SIDEBAR_EXPANDED_WIDTH}px`);

    // Collapse on desktop, shrink to <=639px, then return to >=640px -> restores 64px
    await user.click(screen.getByRole("button", { name: "收起导航栏 (⌘B)" }));
    expect(sidebar.style.width).toBe(`${SIDEBAR_COLLAPSED_WIDTH}px`);

    act(() => {
      media.setMatch("(max-width: 639px)", true);
    });
    expect(sidebar.style.width).toBe("");
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBe("1");

    act(() => {
      media.setMatch("(max-width: 639px)", false);
    });
    expect(sidebar.style.width).toBe(`${SIDEBAR_COLLAPSED_WIDTH}px`);
    expect(sidebar).toHaveAttribute("data-collapsed", "true");
  });
});
