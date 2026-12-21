import { useTranslation } from "react-i18next";

import type { AdminRequest } from "../../api";
import { EmptyState } from "../../components/EmptyState";
import { BookmarkIcon } from "../../components/Icons";
import { formatDateTime } from "./adminFormatters";

export interface RequestsTabProps {
  requests: AdminRequest[];
  lang: "el" | "en";
}

export default function RequestsTab({ requests, lang }: RequestsTabProps) {
  const { t } = useTranslation();

  if (requests.length === 0) {
    return (
      <EmptyState
        framed
        icon={<BookmarkIcon className="h-7 w-7" />}
        title={t("admin.noRequests")}
        blurb={t("admin.noRequestsBlurb")}
      />
    );
  }

  return (
    <ul className="group-list">
      {requests.map((item) => (
        <li
          key={item.id}
          className="row flex-col items-start gap-2 py-3 sm:flex-row sm:items-center sm:gap-3 sm:py-2.5"
        >
          <div className="w-full min-w-0 flex-1 sm:w-auto">
            <p className="min-w-0 whitespace-normal break-words text-body text-label">
              {item.title}
            </p>
            <p className="min-w-0 whitespace-normal break-words text-footnote text-label-2">
              {item.user} · {formatDateTime(item.created_at, lang)}
            </p>
          </div>
          <span
            className={`tag shrink-0 ${
              item.result === "submitted" || item.result === "completed"
                ? "tag-green"
                : item.result === "cancelled"
                  ? "tag-gray"
                  : "tag-red"
            }`}
          >
            {t(`admin.requestResult.${item.result}`, { defaultValue: item.result })}
          </span>
        </li>
      ))}
    </ul>
  );
}
