import { useEffect, useState, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";

import { useAuth } from "../auth";
import { Avatar } from "../components/Avatar";
import { LazySheetSlot, retryableLazy as lazy } from "../components/ChunkErrorBoundary";
import {
  BookIcon,
  ChevronRight,
  LogOutIcon,
  PhoneIcon,
  ShieldIcon,
} from "../components/Icons";
import { CountBadge, useAdminAttentionCounts } from "../components/Layout";
import { NavBar } from "../components/NavBar";
import { NotificationSettings } from "../components/Notifications";
import { Segmented } from "../components/Segmented";
import { usePWAInstall } from "../utils/pwaInstall";

const PWAInstallModal = lazy(() =>
  import("../components/PWAInstallModal").then((m) => ({ default: m.PWAInstallModal })),
);
const ConfirmSheet = lazy(() =>
  import("../components/Sheet").then((m) => ({ default: m.ConfirmSheet })),
);

/**
 * Profile, laid out like iOS Settings: who you are, your one preference, the
 * owner's tools, and signing out — each in its own inset group.
 *
 * This replaces the old account pop-up. A tab should lead somewhere, and a
 * sheet that opened from a tab left the tab bar pointing at nothing.
 */
export default function AccountPage() {
  const { t, i18n } = useTranslation();
  const { user, signOut, setLocale, pendingLocaleSync, localeSyncFailed } = useAuth();
  const { isStandalone } = usePWAInstall();
  const [showInstall, setShowInstall] = useState(false);
  const [hasOpenedInstall, setHasOpenedInstall] = useState(false);
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [hasOpenedSignOut, setHasOpenedSignOut] = useState(false);

  useEffect(() => {
    if (showInstall) setHasOpenedInstall(true);
  }, [showInstall]);

  useEffect(() => {
    if (confirmSignOut) setHasOpenedSignOut(true);
  }, [confirmSignOut]);

  const isAdmin = user?.role === "admin";
  const language = i18n.language === "el" ? "el" : "en";
  const { openEscalations, pendingApprovals, total: adminAttentionTotal } =
    useAdminAttentionCounts(isAdmin);
  const adminRowTarget = getAdminRowTarget(openEscalations, pendingApprovals);
  const adminRowSubtitle = formatAdminRowSubtitle(openEscalations, pendingApprovals, t);

  return (
    <div className="pb-tabbar">
      <NavBar title={t("nav.account")} large width="max-w-2xl" />

      <div className="mx-auto w-full max-w-2xl space-y-6 px-5 sm:px-6 lg:px-8">
        {/* Identity */}
        <section className="group-list dot-field-corner relative overflow-hidden">
          <div className="relative z-[1] flex items-center gap-4 px-4 py-4">
            <Avatar user={user} size={60} />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="min-w-0 max-w-full text-title3 font-semibold text-label [overflow-wrap:anywhere]">
                  {user?.username}
                </p>
                <span className={`tag px-2 text-caption2 ${isAdmin ? "tag-orange" : "tag-gray"}`}>
                  {isAdmin ? t("account.owner") : t("account.member")}
                </span>
              </div>
              {user?.email && (
                <p className="mt-0.5 break-words text-subhead text-label-2">{user.email}</p>
              )}
            </div>
          </div>
        </section>

        <section>
          <h2 className="group-header">{t("account.language")}</h2>
          <Segmented
            label={t("account.language")}
            value={language}
            onChange={(code) => {
              void setLocale(code);
            }}
            options={[
              { value: "el", label: "Ελληνικά" },
              { value: "en", label: "English" },
            ]}
          />
          {(pendingLocaleSync || localeSyncFailed) && (
            <p className="group-footer" aria-live="polite">
              {pendingLocaleSync ? t("account.languageOffline") : t("account.languageSyncFailed")}
            </p>
          )}
        </section>

        <NotificationSettings onRequestInstall={() => setShowInstall(true)} />

        {isAdmin && (
          <section>
            <h2 className="group-header">{t("account.ownerTools")}</h2>
            <div className="group-list group-list-icons">
              <LinkRow
                to={adminRowTarget}
                tile="tile-violet"
                icon={<ShieldIcon className="h-[18px] w-[18px] [stroke-width:2]" />}
                title={t("account.adminPanel")}
                subtitle={adminRowSubtitle}
                badge={
                  adminAttentionTotal > 0
                    ? {
                        count: adminAttentionTotal,
                        label: t("admin.tabBadge", { count: adminAttentionTotal }),
                      }
                    : undefined
                }
              />
            </div>
          </section>
        )}

        {/* The owner's tab bar has Admin where everyone else has Help. */}
        {isAdmin && (
          <section>
            <h2 className="group-header">{t("account.support")}</h2>
            <div className="group-list group-list-icons">
              <LinkRow
                to="/guides"
                tile="tile-blue"
                icon={<BookIcon className="h-[18px] w-[18px] [stroke-width:2]" />}
                title={t("guides.title")}
                subtitle={t("account.helpGuidesSub")}
              />
            </div>
          </section>
        )}

        {!isStandalone && (
          <section>
            <h2 className="group-header">{t("account.app")}</h2>
            <div className="group-list group-list-icons">
              <button
                type="button"
                onClick={() => setShowInstall(true)}
                className="row row-press"
              >
                <span className="icon-tile tile-orange">
                  <PhoneIcon className="h-[18px] w-[18px] [stroke-width:2]" />
                </span>
                <RowText title={t("account.installApp")} subtitle={t("account.installAppSub")} />
                <ChevronRight className="row-chevron h-5 w-5 shrink-0 text-label-3" />
              </button>
            </div>
          </section>
        )}

        <section className="group-list">
          <button
            type="button"
            onClick={() => setConfirmSignOut(true)}
            className="row row-press justify-center text-body font-medium text-danger"
          >
            <LogOutIcon className="h-5 w-5" />
            <span>{t("nav.signOut")}</span>
          </button>
        </section>

        <p className="pb-2 text-center text-footnote text-label-3">MorpiceHub</p>
      </div>

      {(hasOpenedInstall || showInstall) && (
        <LazySheetSlot
          chunk={PWAInstallModal}
          open={showInstall}
          onClose={() => setShowInstall(false)}
        >
          <PWAInstallModal isOpen={showInstall} onClose={() => setShowInstall(false)} />
        </LazySheetSlot>
      )}

      {(hasOpenedSignOut || confirmSignOut) && (
        <LazySheetSlot
          chunk={ConfirmSheet}
          open={confirmSignOut}
          onClose={() => setConfirmSignOut(false)}
        >
          <ConfirmSheet
            open={confirmSignOut}
            onClose={() => setConfirmSignOut(false)}
            title={t("account.signOutTitle")}
            message={t("account.signOutBody")}
            confirmLabel={t("nav.signOut")}
            cancelLabel={t("account.cancel")}
            onConfirm={() => {
              setConfirmSignOut(false);
              void signOut();
            }}
          />
        </LazySheetSlot>
      )}
    </div>
  );
}

function RowText({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <span className="min-w-0 flex-1 py-0.5">
      <span className="block break-words text-body text-label">{title}</span>
      {subtitle && <span className="block break-words text-subhead text-label-2">{subtitle}</span>}
    </span>
  );
}

export function getAdminRowTarget(openEscalations: number, pendingApprovals: number): string {
  return openEscalations === 0 && pendingApprovals > 0 ? "/admin?tab=approvals" : "/admin";
}

export function formatAdminRowSubtitle(
  openEscalations: number,
  pendingApprovals: number,
  t: TFunction,
): string {
  const parts: string[] = [];
  if (openEscalations > 0) {
    parts.push(t("account.adminOpenEscalations", { count: openEscalations }));
  }
  if (pendingApprovals > 0) {
    parts.push(t("account.adminPendingApprovals", { count: pendingApprovals }));
  }
  return parts.length > 0 ? parts.join(" · ") : t("account.adminPanelSub");
}

function LinkRow({
  to,
  tile,
  icon,
  title,
  subtitle,
  badge,
}: {
  to: string;
  tile: string;
  icon: ReactNode;
  title: string;
  subtitle?: string;
  badge?: { count: number; label: string };
}) {
  return (
    <Link to={to} className="row row-press">
      <span className={`icon-tile ${tile}`}>{icon}</span>
      <RowText title={title} subtitle={subtitle} />
      <span className="flex shrink-0 items-center gap-2">
        {badge && badge.count > 0 && (
          <CountBadge
            count={badge.count}
            label={badge.label}
            className="shrink-0 !shadow-none"
          />
        )}
        <ChevronRight className="row-chevron h-5 w-5 shrink-0 text-label-3" />
      </span>
    </Link>
  );
}
