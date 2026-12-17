import type { RefObject } from "react";
import { useTranslation } from "react-i18next";

export function SkipToContentLink({
  targetRef,
  targetId = "main-content",
}: {
  targetRef?: RefObject<HTMLElement>;
  targetId?: string;
}) {
  const { t } = useTranslation();

  return (
    <a
      href={`#${targetId}`}
      onClick={(event) => {
        event.preventDefault();
        const target =
          targetRef?.current ?? (document.getElementById(targetId) as HTMLElement | null);
        target?.focus();
      }}
      className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[80] focus:rounded-full focus:bg-accent focus:px-4 focus:py-2.5 focus:text-subhead focus:font-semibold focus:text-accent-on focus:shadow-lg"
    >
      {t("nav.skipToContent")}
    </a>
  );
}
