// WealthOS AI brand mark: three stacked layers (income, savings, investments) forming one
// "operating system" for your money. The gold top layer is the AI on top. The lower layers use the
// theme accent, so the mark follows light and dark mode.
export const LOGO_GOLD = "#EF9F27";

export function LogoMark({ size = 28, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      className={`shrink-0 text-marigold-500 ${className}`}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M24 6 L42 15 L24 24 L6 15 Z" fill={LOGO_GOLD} />
      <path d="M6 23 L24 32 L42 23" fill="none" stroke="currentColor" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M6 31 L24 40 L42 31" fill="none" stroke="currentColor" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function Logo({ size = 28, className = "", textClassName = "text-lg" }: { size?: number; className?: string; textClassName?: string }) {
  return (
    <span className={`inline-flex items-center gap-2 ${className}`}>
      <LogoMark size={size} />
      <span className={`font-display tracking-tight text-ink ${textClassName}`}>
        WealthOS <span className="text-marigold-500">AI</span>
      </span>
    </span>
  );
}
