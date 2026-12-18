import { useId } from "react";

/** The brand glyph: a play triangle on a warm rounded tile. */
export function BrandMark({ size = 36 }: { size?: number }) {
  const uid = useId().replace(/:/g, "");
  const gradId = `bm-grad-${uid}`;
  const bloomId = `bm-bloom-${uid}`;
  const coneId = `bm-cone-${uid}`;
  const rimId = `bm-rim-${uid}`;
  const clipId = `bm-clip-${uid}`;
  const pathId = `bm-path-${uid}`;

  return (
    <span
      className="relative flex shrink-0 items-center justify-center overflow-hidden rounded-[26%] bg-canvas shadow-[0_8px_20px_-10px_rgb(242_114_18/0.45),inset_0_0.5px_0_rgb(255_240_226/0.22),inset_0_0_0_0.5px_rgb(216_140_90/0.22)]"
      style={{ width: size, height: size }}
    >
      <svg viewBox="0 0 512 512" className="h-full w-full" aria-hidden="true">
        <defs>
          <radialGradient id={bloomId} cx="54%" cy="50%" r="58%">
            <stop offset="0%" stopColor="#f27212" stopOpacity="0.24" />
            <stop offset="50%" stopColor="#d88c5a" stopOpacity="0.07" />
            <stop offset="100%" stopColor="#141211" stopOpacity="0" />
          </radialGradient>
          <linearGradient id={gradId} x1="10%" y1="45%" x2="94%" y2="55%">
            <stop offset="0%" stopColor="#fff8f2" />
            <stop offset="22%" stopColor="#f7ccb0" />
            <stop offset="56%" stopColor="#f27212" />
            <stop offset="86%" stopColor="#d88c5a" />
            <stop offset="100%" stopColor="#b04a14" />
          </linearGradient>
          <radialGradient id={coneId} cx="18%" cy="50%" r="82%">
            <stop offset="0%" stopColor="#fff8f2" stopOpacity="0.45" />
            <stop offset="44%" stopColor="#f27212" stopOpacity="0.22" />
            <stop offset="100%" stopColor="#141211" stopOpacity="0" />
          </radialGradient>
          <linearGradient id={rimId} x1="10%" y1="20%" x2="90%" y2="80%">
            <stop offset="0%" stopColor="#fff8f2" stopOpacity="0.62" />
            <stop offset="50%" stopColor="#fff8f2" stopOpacity="0.18" />
            <stop offset="100%" stopColor="#f27212" stopOpacity="0.08" />
          </linearGradient>
          <path
            id={pathId}
            d="M 112 188 C 112 162, 136 148, 160 160 C 190 176, 218 210, 240 232 C 246 238, 254 238, 260 231 C 288 198, 324 144, 354 122 C 376 106, 404 120, 404 150 L 404 362 C 404 388, 384 400, 366 400 C 348 400, 336 384, 336 360 L 336 244 C 336 236, 330 235, 325 241 C 302 270, 280 298, 262 314 C 252 321, 242 320, 232 312 C 212 295, 192 270, 175 248 C 170 242, 166 243, 166 251 L 166 328 C 166 348, 152 360, 138 360 C 122 360, 112 346, 112 328 Z"
          />
          <clipPath id={clipId}>
            <use href={`#${pathId}`} />
          </clipPath>
        </defs>
        <rect width="512" height="512" fill={`url(#${bloomId})`} />
        <use href={`#${pathId}`} fill={`url(#${gradId})`} />
        <g clipPath={`url(#${clipId})`}>
          <path d="M 100 182 L 425 96 L 425 416 L 100 330 Z" fill={`url(#${coneId})`} />
        </g>
        <use href={`#${pathId}`} fill="none" stroke={`url(#${rimId})`} strokeWidth="2.4" />
      </svg>
    </span>
  );
}
