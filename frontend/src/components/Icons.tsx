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
