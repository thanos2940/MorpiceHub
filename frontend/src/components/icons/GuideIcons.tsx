/** Guide and device icons used by Guides, DeviceFrame, and PWA install surfaces. */

import { PlusIcon } from "./ActionIcons";
import { BookIcon, SubtitlesIcon } from "./NavIcons";
import { Svg, type IconProps } from "./Svg";

export const TvIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect width="20" height="15" x="2" y="3" rx="2" />
    <polyline points="17 21 12 18 7 21" />
  </Svg>
);

export const RemoteIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="7" y="2" width="10" height="20" rx="3" />
    <circle cx="12" cy="7" r="1.5" />
    <circle cx="12" cy="12" r="2.5" />
    <line x1="12" y1="17" x2="12.01" y2="17" />
  </Svg>
);

export const PhoneIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect width="14" height="20" x="5" y="2" rx="2" />
    <path d="M12 18h.01" />
  </Svg>
);

export const MonitorIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect width="20" height="14" x="2" y="3" rx="2" />
    <line x1="8" x2="16" y1="21" y2="21" />
    <line x1="12" x2="12" y1="17" y2="21" />
  </Svg>
);

export const PinIcon = (p: IconProps) => (
  <Svg {...p}>
    <line x1="12" y1="17" x2="12" y2="22" />
    <path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a1 1 0 0 0 1-1V3a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z" />
  </Svg>
);

export const ShareIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
    <polyline points="16 6 12 2 8 6" />
    <line x1="12" y1="2" x2="12" y2="15" />
  </Svg>
);

export const LinkIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
  </Svg>
);

/** Guide icons, keyed by the `icon` field in a guide's frontmatter. */
export const GuideIcon = ({ name, className }: { name: string; className?: string }) => {
  switch (name) {
    case "pin":
      return <PinIcon className={className} />;
    case "captions":
      return <SubtitlesIcon className={className} />;
    case "gauge":
      return (
        <Svg className={className}>
          <path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z" />
          <path d="M13.4 10.6 19 5M20.5 16a9 9 0 1 0-17 0" />
        </Svg>
      );
    case "plus":
      return <PlusIcon className={className} />;
    case "rocket":
      return (
        <Svg className={className}>
          <path d="M4.5 16.5c-1.5 1.3-2 5.5-2 5.5s4.2-.5 5.5-2c.7-.8.7-2.1-.1-2.8a2 2 0 0 0-3.4-.7z" />
          <path d="M12 15 9 12a11 11 0 0 1 2-6c2-2.5 5-3.5 8-3 .5 3-.5 6-3 8a11 11 0 0 1-4 2z" />
        </Svg>
      );
    default:
      return <BookIcon className={className} />;
  }
};
