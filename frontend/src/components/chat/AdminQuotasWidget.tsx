import { useTranslation } from "react-i18next";

import type { ChatWidget } from "../../api";
import { UserIcon } from "../Icons";
import { QuotaMeterRow } from "../QuotaMeterRow";

export type AdminQuotasData = Extract<ChatWidget, { kind: "admin_quotas" }>;

export function AdminQuotasWidget({ widget }: { widget: AdminQuotasData }) {
  const { t, i18n } = useTranslation();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";
  const users = widget.users ?? [];

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="icon-tile tile-blue">
            <UserIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="min-w-0 break-words text-body font-semibold text-label">
            {t("chat.widgets.adminQuotasTitle", { defaultValue: "User request quotas" })}
          </h2>
        </div>
        <span className="tag tag-blue tabular-nums">{users.length}</span>
      </div>

      {!widget.configured ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.quotasNotConfigured", {
            defaultValue: "Pulsarr is not configured on this server.",
          })}
        </p>
      ) : users.length === 0 ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.noQuotaUsers", { defaultValue: "No users found." })}
        </p>
      ) : (
        <ul className="group-list mt-3 bg-surface-2">
          {users.map((entry, idx) => {
            const movieMeter = entry.quota?.movie ?? null;
            const showMeter = entry.quota?.show ?? null;
            const heldMovies = Number(entry.pending_held?.movie ?? movieMeter?.pending_held ?? 0);
            const heldShows = Number(entry.pending_held?.show ?? showMeter?.pending_held ?? 0);
            const totalHeld = heldMovies + heldShows;
            const hasMeters = Boolean(movieMeter || showMeter);

            return (
              <li key={entry.user_id ?? `${entry.username}-${idx}`} className="px-3.5 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 max-w-full break-words text-subhead font-semibold text-label [overflow-wrap:anywhere]">
                    {entry.username}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {entry.can_request === false && (
                      <span className="tag tag-red">
                        {t("chat.widgets.requestsDisabled", { defaultValue: "Requests off" })}
                      </span>
                    )}
                    {totalHeld > 0 && (
                      <span className="tag tag-amber tabular-nums">
                        {t("chat.widgets.heldRequestsCount", {
                          count: totalHeld,
                          defaultValue: `${totalHeld} held`,
                        })}
                      </span>
                    )}
                  </div>
                </div>

                {hasMeters ? (
                  <div className="mt-2.5 space-y-2.5">
                    {movieMeter && (
                      <QuotaMeterRow
                        label={t("chat.widgets.moviesQuota")}
                        meter={movieMeter}
                        lang={lang}
                      />
                    )}
                    {showMeter && (
                      <QuotaMeterRow
                        label={t("chat.widgets.showsQuota")}
                        meter={showMeter}
                        lang={lang}
                      />
                    )}
                  </div>
                ) : (
                  <p className="mt-1.5 text-footnote text-label-3">
                    {t("chat.widgets.noQuotaLimit", {
                      defaultValue: "No request limit configured.",
                    })}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export default AdminQuotasWidget;
