import type { User } from "../api";

/** The Plex avatar, or initials on a warm tile when there is none. */
export function Avatar({
  user,
  size,
  className = "",
}: {
  user: User | null;
  /** Pixel size; the initials scale with it. */
  size: number;
  className?: string;
}) {
  if (user?.avatar_url) {
    return (
      <img
        src={user.avatar_url}
        alt=""
        width={size}
        height={size}
        decoding="async"
        {...({ fetchpriority: "low" } as Record<string, string>)}
        style={{ width: size, height: size }}
        className={`shrink-0 rounded-full object-cover ring-1 ring-white/10 ${className}`}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.38) }}
      className={`flex shrink-0 items-center justify-center rounded-full tile-orange font-semibold ${className}`}
    >
      {(user?.username ?? "M").slice(0, 1).toUpperCase()}
    </span>
  );
}
