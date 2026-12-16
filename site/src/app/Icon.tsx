import { ICONS, type IconName } from "../lib/icons.ts";

export function Icon({ name, size = 20, className = "" }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg className={`icon ${className}`} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {ICONS[name].map(([Tag, attrs], i) => {
        const { key: _ignored, ...rest } = attrs as Record<string, string | number>;
        return <Tag key={i} {...(rest as any)} />;
      })}
    </svg>
  );
}
