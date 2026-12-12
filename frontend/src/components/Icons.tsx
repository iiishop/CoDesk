import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function baseProps(size = 16, rest: SVGProps<SVGSVGElement>) {
  return {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.65,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
    style: { flexShrink: 0, ...rest.style },
    ...rest,
  };
}

export function BrandGlyph({ size = 18, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M12 3L20 7.5V16.5L12 21L4 16.5V7.5L12 3Z" />
      <path d="M12 12L20 7.5" />
      <path d="M12 12L4 7.5" />
      <path d="M12 12V21" />
    </svg>
  );
}

export function WorkspaceIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <rect x="3.5" y="3.5" width="7" height="7" rx="2" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="2" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="2" />
      <rect x="13.5" y="13.5" width="7" height="7" rx="2" />
    </svg>
  );
}

export function CanvasIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M12 3.5L21 8.5L12 13.5L3 8.5L12 3.5Z" />
      <path d="M3 13.5L12 18.5L21 13.5" />
    </svg>
  );
}

export function OrganizationIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <circle cx="12" cy="5.5" r="2.5" />
      <circle cx="5.5" cy="18" r="2.5" />
      <circle cx="18.5" cy="18" r="2.5" />
      <path d="M12 8V12.5" />
      <path d="M12 12.5L7.2 16" />
      <path d="M12 12.5L16.8 16" />
    </svg>
  );
}

export function SystemIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M4 7H14" />
      <circle cx="17" cy="7" r="2.5" />
      <path d="M10 17H20" />
      <circle cx="7" cy="17" r="2.5" />
    </svg>
  );
}

export function RefreshIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M20 12A8 8 0 1 1 17.6 6.3" />
      <path d="M20 4V9H15" />
    </svg>
  );
}

export function DownloadIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M12 4V15" />
      <path d="M7.5 11L12 15.5L16.5 11" />
      <path d="M5 19.5H19" />
    </svg>
  );
}

export function CopyIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <rect x="9" y="9" width="11" height="11" rx="2.5" />
      <path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5V4.5A1.5 1.5 0 0 1 4.5 3H13.5A1.5 1.5 0 0 1 15 4.5V5" />
    </svg>
  );
}

export function CheckStrokeIcon({
  size = 13,
  withRing = false,
  ...rest
}: IconProps & { withRing?: boolean }) {
  return (
    <svg {...baseProps(size, rest)}>
      {withRing && (
        <circle
          cx="12"
          cy="12"
          r="9.5"
          pathLength={1}
          className="cd-stroke-ring"
        />
      )}
      <path
        d="M6.5 12.5L10.3 16.2L17.5 8.5"
        pathLength={1}
        className="cd-stroke-check"
      />
    </svg>
  );
}

export function CloseIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M6 6L18 18" />
      <path d="M18 6L6 18" />
    </svg>
  );
}

export function AlertIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8V12.5" />
      <path d="M12 16H12.01" />
    </svg>
  );
}

export function PulseIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M3 12H7L10 5.5L14 18.5L17 12H21" />
    </svg>
  );
}

export function DocumentIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M6 3.5H14L18.5 8V20.5H6V3.5Z" />
      <path d="M14 3.5V8H18.5" />
      <path d="M9 12H15" />
      <path d="M9 15.5H13.5" />
    </svg>
  );
}

export function SearchIcon({ size = 15, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16L20 20" />
    </svg>
  );
}

export function SendIcon({ size = 15, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M12 19V5" />
      <path d="M6.5 10.5L12 5L17.5 10.5" />
    </svg>
  );
}

export function PlusIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M12 5V19" />
      <path d="M5 12H19" />
    </svg>
  );
}

export function MoreIcon({ size = 15, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <circle cx="6" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="18" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function SidebarToggleIcon({ size = 15, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <rect x="3.5" y="4" width="17" height="16" rx="3" />
      <path d="M9 4V20" />
    </svg>
  );
}

export function UploadIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M12 15V4" />
      <path d="M7.5 8.5L12 4L16.5 8.5" />
      <path d="M5 19.5H19" />
    </svg>
  );
}

export function HistoryIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M4 12A8 8 0 1 0 6.3 6.3" />
      <path d="M4 4V8.5H8.5" />
      <path d="M12 8V12L14.8 14" />
    </svg>
  );
}

export function SparklesIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M12 3L13.9 8.6L19.5 10.5L13.9 12.4L12 18L10.1 12.4L4.5 10.5L10.1 8.6L12 3Z" />
      <path d="M18.5 15.5L19.3 17.7L21.5 18.5L19.3 19.3L18.5 21.5L17.7 19.3L15.5 18.5L17.7 17.7L18.5 15.5Z" />
    </svg>
  );
}

export function EyeIcon({ size = 15, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M2.5 12C4.5 7.8 8 6 12 6C16 6 19.5 7.8 21.5 12C19.5 16.2 16 18 12 18C8 18 4.5 16.2 2.5 12Z" />
      <circle cx="12" cy="12" r="2.8" />
    </svg>
  );
}

export function EyeOffIcon({ size = 15, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M3 3L21 21" />
      <path d="M10.6 6.2A9.7 9.7 0 0 1 12 6C16 6 19.5 7.8 21.5 12A13.8 13.8 0 0 1 18 16.3" />
      <path d="M6.2 7.8A13.8 13.8 0 0 0 2.5 12C4.5 16.2 8 18 12 18C13.6 18 15 17.6 16.3 17" />
    </svg>
  );
}

export function EditIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M4 20H8.5L18.5 10L14 5.5L4 15.5V20Z" />
      <path d="M12.5 7L17 11.5" />
    </svg>
  );
}

export function TrashIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M4 7H20" />
      <path d="M9 4H15" />
      <path d="M6.5 7L7.5 19.5H16.5L17.5 7" />
    </svg>
  );
}

export function MergeIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <circle cx="6.5" cy="6" r="2" />
      <circle cx="17.5" cy="6" r="2" />
      <circle cx="12" cy="18.5" r="2" />
      <path d="M6.5 8V10.5C6.5 12.2 12 13 12 16.5" />
      <path d="M17.5 8V10.5C17.5 12.2 12 13 12 16.5" />
    </svg>
  );
}

export function StopIcon({ size = 13, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function TeamIcon({ size = 15, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <circle cx="9" cy="8.5" r="2.8" />
      <path d="M4 18.5C4.6 15.6 6.6 14 9 14C11.4 14 13.4 15.6 14 18.5" />
      <circle cx="16.5" cy="9.5" r="2.2" />
      <path d="M15 14.5C17.2 14.5 19.2 15.8 20 18.5" />
    </svg>
  );
}

export function ProjectIcon({ size = 15, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M3.5 7.5A2 2 0 0 1 5.5 5.5H10L12 7.5H18.5A2 2 0 0 1 20.5 9.5V17.5A2 2 0 0 1 18.5 19.5H5.5A2 2 0 0 1 3.5 17.5V7.5Z" />
    </svg>
  );
}

export function TopicIcon({ size = 15, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M10 4L7 20" />
      <path d="M17 4L14 20" />
      <path d="M4 9.5H20" />
      <path d="M3 15H19" />
    </svg>
  );
}

export function WorkItemsIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <rect x="4" y="4" width="16" height="16" rx="3" />
      <path d="M8.5 10.5L10.8 12.8L15.5 8" />
      <path d="M8.5 16H15.5" />
    </svg>
  );
}

export function LinkIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M10 13.5A4.5 4.5 0 0 0 16.4 13.5L18.5 11.4A4.5 4.5 0 0 0 12.1 5L10.8 6.3" />
      <path d="M14 10.5A4.5 4.5 0 0 0 7.6 10.5L5.5 12.6A4.5 4.5 0 0 0 11.9 19L13.2 17.7" />
    </svg>
  );
}

export function ExternalLinkIcon({ size = 13, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M14 4.5H19.5V10" />
      <path d="M10.5 13.5L19.5 4.5" />
      <path d="M18.5 14V18A1.5 1.5 0 0 1 17 19.5H6A1.5 1.5 0 0 1 4.5 18V7A1.5 1.5 0 0 1 6 5.5H10" />
    </svg>
  );
}

export function DispatchIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M20 4L10 14" />
      <path d="M20 4L13.5 20L10 14L4 10.5L20 4Z" />
    </svg>
  );
}

export function BlockedIcon({ size = 13, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M6.2 6.2L17.8 17.8" />
    </svg>
  );
}

export function BranchPrIcon({ size = 13, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <circle cx="6.5" cy="6" r="2" />
      <circle cx="6.5" cy="18" r="2" />
      <circle cx="17.5" cy="18" r="2" />
      <path d="M6.5 8V16" />
      <path d="M13 6H15.5A2 2 0 0 1 17.5 8V16" />
      <path d="M14.5 4L12.5 6L14.5 8" />
    </svg>
  );
}

export function InboxIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M4.5 13L6.2 5.8A2 2 0 0 1 8.15 4.25H15.85A2 2 0 0 1 17.8 5.8L19.5 13" />
      <path d="M4.5 13H8.5L10 15.5H14L15.5 13H19.5V17.5A2 2 0 0 1 17.5 19.5H6.5A2 2 0 0 1 4.5 17.5V13Z" />
    </svg>
  );
}

export function ChevronDownIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M6 9L12 15L18 9" />
    </svg>
  );
}

/* ===== M2a Canvas Linear Icons (strokeWidth=1.65, currentColor) ===== */

export function PointerIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M5.5 4L18.5 11.2L12.5 12.8L10.2 19L5.5 4Z" />
    </svg>
  );
}

export function HandIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M8.5 12.5V6.2A1.2 1.2 0 0 1 10.9 6.2V11" />
      <path d="M10.9 10.5V5A1.2 1.2 0 0 1 13.3 5V10.5" />
      <path d="M13.3 10.5V6.2A1.2 1.2 0 0 1 15.7 6.2V11.2" />
      <path d="M15.7 11.2V8.2A1.2 1.2 0 0 1 18.1 8.2V14A6 6 0 0 1 12.1 20H11.2A5.2 5.2 0 0 1 6.4 16.8L4.9 13.2A1.3 1.3 0 0 1 7.1 11.8L8.5 13.5" />
    </svg>
  );
}

export function PenIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M16.5 3.5L20.5 7.5L8.5 19.5H4.5V15.5L16.5 3.5Z" />
      <path d="M13.8 6.2L17.8 10.2" />
    </svg>
  );
}

export function HighlighterIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M9.5 14.5L16.8 7.2A2.2 2.2 0 0 0 13.7 4.1L6.4 11.4L5.5 15.5L9.5 14.5Z" />
      <path d="M11.8 6L14.9 9.1" />
      <path d="M4.5 19.5H19.5" />
    </svg>
  );
}

export function EraserIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M7.5 19.5H19.5" />
      <path d="M5.2 14.8L13.5 6.5A2 2 0 0 1 16.3 6.5L19.5 9.7A2 2 0 0 1 19.5 12.5L12.5 19.5H8.5L5.2 16.2A1 1 0 0 1 5.2 14.8Z" />
      <path d="M10.5 9.5L15.5 14.5" />
    </svg>
  );
}

export function TextBoxIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M5.5 6.5H18.5" />
      <path d="M12 6.5V18.5" />
      <path d="M9 18.5H15" />
    </svg>
  );
}

export function ShapesIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <rect x="3.5" y="12.5" width="8" height="8" rx="1.8" />
      <path d="M14.5 4L20.5 10L14.5 16L8.5 10L14.5 4Z" />
    </svg>
  );
}

export function ConnectorIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <circle cx="5.5" cy="18" r="2" />
      <path d="M7.5 18H12V6H18" />
      <path d="M15.5 3.8L18.5 6L15.5 8.2" />
    </svg>
  );
}

export function UndoIcon({ size = 15, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M8.5 7H14.5A4.5 4.5 0 1 1 14.5 16H9.5" />
      <path d="M11 4.2L8 7L11 9.8" />
    </svg>
  );
}

export function RedoIcon({ size = 15, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M15.5 7H9.5A4.5 4.5 0 1 0 9.5 16H14.5" />
      <path d="M13 4.2L16 7L13 9.8" />
    </svg>
  );
}

export function ImageIcon({ size = 15, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <circle cx="8.5" cy="9.5" r="1.4" />
      <path d="M4.5 17L9.5 12.2L13 15.5L15.8 12.8L19.5 16.5" />
    </svg>
  );
}

export function FreezeIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M12 3.5V20.5" />
      <path d="M4.6 7.8L19.4 16.2" />
      <path d="M19.4 7.8L4.6 16.2" />
      <path d="M9.8 5.2L12 7.2L14.2 5.2" />
      <path d="M9.8 18.8L12 16.8L14.2 18.8" />
    </svg>
  );
}

export function MinusIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M5.5 12H18.5" />
    </svg>
  );
}

export function CanvasChevronDownIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M6.5 9.5L12 15L17.5 9.5" />
    </svg>
  );
}

export function CommitmentIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M5 9H19" />
      <path d="M15.5 5.5L19 9L15.5 12.5" />
      <path d="M19 15H5" />
      <path d="M8.5 11.5L5 15L8.5 18.5" />
    </svg>
  );
}

export function BringForwardIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M12 18V6" />
      <path d="M7.5 10.5L12 6L16.5 10.5" />
    </svg>
  );
}

/* ===== M2b Canvas Agent & Widget Icons (strokeWidth=1.5, currentColor) ===== */

export function LassoSparkleIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path
        d="M6.2 17.4C4.2 15.8 3.5 13 4.4 10.2C5.4 7.1 8.5 5 12 5C15.8 5 18.8 7.5 19.3 10.9"
        strokeDasharray="3.2 2.4"
      />
      <path d="M17.5 14L18.3 16.2L20.5 17L18.3 17.8L17.5 20L16.7 17.8L14.5 17L16.7 16.2L17.5 14Z" />
      <path d="M9.2 18.6C10.2 18.9 11.4 19 12.6 18.9" strokeDasharray="2.4 2.2" />
    </svg>
  );
}

export function WidgetLayoutIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <rect x="3.5" y="4" width="17" height="16" rx="3" />
      <path d="M3.5 9.5H20.5" />
      <path d="M11 9.5V20" />
      <circle cx="6.75" cy="6.75" r="0.8" fill="currentColor" stroke="none" />
      <path d="M14 13.5H17.5" />
      <path d="M14 16.5H16.5" />
    </svg>
  );
}

export function HistoryClockIcon({ size = 14, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <path d="M4.5 12A7.5 7.5 0 1 0 6.8 6.6L4.5 8.8" />
      <path d="M4.5 5V8.8H8.3" />
      <path d="M12 8.2V12.2L14.8 13.8" />
    </svg>
  );
}

export function LockShieldIcon({ size = 16, ...rest }: IconProps) {
  return (
    <svg {...baseProps(size, rest)}>
      <rect x="5" y="11" width="14" height="9" rx="2.5" />
      <path d="M8.5 11V8A3.5 3.5 0 0 1 15.5 8V11" />
    </svg>
  );
}
