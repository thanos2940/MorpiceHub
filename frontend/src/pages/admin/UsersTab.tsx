import { memo, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { api, type AdminUser, type PlexLibrarySection } from "../../api";
import { CheckIcon, SendIcon, Spinner, XIcon } from "../../components/Icons";
import { Switch } from "../../components/Switch";
import type { ToastData } from "../../components/Toast";
import { resolveAdminError, type ResolvedAdminError } from "../../utils/adminLocalization";
import { formatDateOnly } from "./adminFormatters";

export interface UsersTabProps {
  users: AdminUser[];
  libraries: PlexLibrarySection[];
  selectedLibs: Set<number>;
  librariesError: ResolvedAdminError | null;
  retryingLibraries: boolean;
  emailConfigured: boolean;
  lang: "el" | "en";
  onToggleLibrary: (id: number) => void;
  onRetryLibraries: () => void;
  onUserUpdated: (user: AdminUser) => void;
  onToast: (toast: ToastData | null) => void;
}

export default function UsersTab({
  users,
  libraries,
  selectedLibs,
  librariesError,
  retryingLibraries,
  emailConfigured,
  lang,
  onToggleLibrary,
  onRetryLibraries,
  onUserUpdated,
  onToast,
}: UsersTabProps) {
  const { t } = useTranslation();
  const [updatingUserId, setUpdatingUserId] = useState<number | null>(null);

  const handleToggleCanRequest = useCallback(
    async (target: AdminUser, next: boolean) => {
      setUpdatingUserId(target.id);
      onToast(null);
      try {
        const res = await api.updateAdminUser(target.id, { can_request: next });
        onUserUpdated(res.user);
        onToast({
          id: `user-${Date.now()}-${target.id}`,
          type: "success",
          title: target.username,
          message: next
            ? t("admin.ops.canRequestEnabled")
            : t("admin.ops.canRequestDisabled"),
        });
      } catch (err) {
        const resolved = resolveAdminError(err, t, t("admin.ops.userUpdateFailed"));
        onToast({
          id: `user-err-${Date.now()}-${target.id}`,
          type: "error",
          title: t("common.error"),
          message: resolved.message,
          diagnostic: resolved.diagnostic,
        });
      } finally {
        setUpdatingUserId(null);
      }
    },
    [t, onUserUpdated, onToast],
  );

  return (
    <div className="space-y-4">
      <UserInviteForm
        libraries={libraries}
        selectedLibs={selectedLibs}
        librariesError={librariesError}
        retryingLibraries={retryingLibraries}
        emailConfigured={emailConfigured}
        lang={lang}
        onToggleLibrary={onToggleLibrary}
        onRetryLibraries={onRetryLibraries}
      />

      <ul className="group-list">
        {users.map((item) => (
          <UserRow
            key={item.id}
            item={item}
            lang={lang}
            updating={updatingUserId === item.id}
            onToggleCanRequest={handleToggleCanRequest}
          />
        ))}
      </ul>
    </div>
  );
}

const UserInviteForm = memo(function UserInviteForm({
  libraries,
  selectedLibs,
  librariesError,
  retryingLibraries,
  emailConfigured,
  lang,
  onToggleLibrary,
  onRetryLibraries,
}: {
  libraries: PlexLibrarySection[];
  selectedLibs: Set<number>;
  librariesError: ResolvedAdminError | null;
  retryingLibraries: boolean;
  emailConfigured: boolean;
  lang: "el" | "en";
  onToggleLibrary: (id: number) => void;
  onRetryLibraries: () => void;
}) {
  const { t } = useTranslation();
  const [inviteIdentifier, setInviteIdentifier] = useState("");
  const [inviteEmail, setInviteEmail] = useState("");
  const [sendWelcome, setSendWelcome] = useState(true);
  const [inviteLocale, setInviteLocale] = useState<"el" | "en">(lang);
  const [inviteLocaleTouched, setInviteLocaleTouched] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [inviteFeedback, setInviteFeedback] = useState<{
    tone: "success" | "warn" | "error";
    text: string;
    diagnostic?: string;
  } | null>(null);

  useEffect(() => {
    if (!inviteLocaleTouched) {
      setInviteLocale(lang);
    }
  }, [lang, inviteLocaleTouched]);

  const submitInvite = async (mode: "full" | "emailOnly") => {
    const cleanId = inviteIdentifier.trim();
    const cleanEmail = inviteEmail.trim();
    if (mode === "full" && !cleanId) return;
    const effectiveEmail = cleanEmail || (cleanId.includes("@") ? cleanId : "");
    if (mode === "emailOnly" && !effectiveEmail) return;

    setInviting(true);
    setInviteFeedback(null);
    try {
      const res = await api.inviteUser({
        identifier: cleanId,
        email: cleanEmail || null,
        library_section_ids: selectedLibs.size > 0 ? [...selectedLibs] : null,
        send_plex_invite: mode === "full",
        send_welcome_email: mode === "emailOnly" ? true : sendWelcome && emailConfigured,
        locale: inviteLocale,
      });

      const target = res.resolved_username || res.resolved_email || cleanId;
      if (mode === "emailOnly") {
        setInviteFeedback({
          tone: "success",
          text: t("admin.invite.successEmailOnly", { email: res.resolved_email || effectiveEmail }),
        });
      } else if (res.email_sent && res.resolved_email) {
        setInviteFeedback({
          tone: "success",
          text:
            res.plex_status === "already_shared"
              ? t("admin.invite.successAlreadyBoth", { email: res.resolved_email })
              : t("admin.invite.successBoth", { email: res.resolved_email }),
        });
        setInviteIdentifier("");
        setInviteEmail("");
      } else if (res.email_reason === "missing_email") {
        setInviteFeedback({
          tone: "warn",
          text: t("admin.invite.successPlexMissingEmail", { target }),
        });
      } else if (res.email_reason === "send_failed") {
        setInviteFeedback({
          tone: "warn",
          text: t("admin.invite.successPlexEmailFailed", { target }),
        });
      } else {
        setInviteFeedback({
          tone: "success",
          text: t("admin.invite.successPlexOnly", { target }),
        });
        setInviteIdentifier("");
        setInviteEmail("");
      }
    } catch (err) {
      const resolved = resolveAdminError(err, t, t("admin.invite.errorGeneric"));
      setInviteFeedback({
        tone: "error",
        text: resolved.message,
        diagnostic: resolved.diagnostic?.detail,
      });
    } finally {
      setInviting(false);
    }
  };

  return (
    <section className="rounded-card bg-surface p-4 sm:p-5">
      <h2 className="text-body font-semibold text-label">{t("admin.invite.title")}</h2>
      <p className="mt-0.5 text-footnote text-label-2">{t("admin.invite.subtitle")}</p>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submitInvite("full");
        }}
        className="mt-4 space-y-3"
      >
        <input
          type="text"
          value={inviteIdentifier}
          onChange={(e) => setInviteIdentifier(e.target.value)}
          placeholder={t("admin.invite.identifierPlaceholder")}
          aria-label={t("admin.invite.identifierPlaceholder")}
          className="field"
        />
        <input
          type="email"
          value={inviteEmail}
          onChange={(e) => setInviteEmail(e.target.value)}
          placeholder={t("admin.invite.emailPlaceholder")}
          aria-label={t("admin.invite.emailPlaceholder")}
          className="field"
        />

        {(libraries.length > 0 || librariesError) && (
          <div>
            <p className="mb-2 text-footnote font-medium text-label-2">
              {t("admin.invite.librariesLabel")}
            </p>
            {librariesError && (
              <div
                role="alert"
                className="flex items-center justify-between gap-2.5 rounded-[12px] border border-warning/25 bg-warning/[0.1] px-3 py-2"
              >
                <span className="min-w-0 break-words text-footnote text-warning">
                  {librariesError.message}
                </span>
                <button
                  type="button"
                  disabled={retryingLibraries}
                  onClick={onRetryLibraries}
                  className="hit-44 inline-flex shrink-0 items-center justify-center rounded-[8px] border border-warning/60 px-2.5 py-1 text-caption font-medium text-warning transition-colors hover:bg-warning/15 active:bg-warning/25 disabled:pointer-events-none disabled:opacity-50"
                >
                  {retryingLibraries ? <Spinner className="h-3.5 w-3.5" /> : t("common.retry")}
                </button>
              </div>
            )}
            {libraries.length > 0 && (
              <div className={`flex flex-wrap gap-2${librariesError ? " mt-2" : ""}`}>
                {libraries.map((lib) => {
                  const active = selectedLibs.has(lib.id);
                  return (
                    <button
                      key={lib.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onToggleLibrary(lib.id)}
                      className="pill"
                    >
                      {lib.title}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {emailConfigured && (
          <div className="space-y-2.5">
            <label className="flex min-h-[44px] cursor-pointer items-center gap-2.5 py-2 text-subhead text-label-2">
              <input
                type="checkbox"
                checked={sendWelcome}
                onChange={(e) => setSendWelcome(e.target.checked)}
                className="hit-44 h-4 w-4 shrink-0 accent-accent"
              />
              <span>{t("admin.invite.sendWelcomeToggle")}</span>
            </label>

            <div>
              <p className="mb-2 text-footnote font-medium text-label-2">
                {t("admin.invite.localeLabel")}
              </p>
              <div className="flex flex-wrap gap-2">
                {(["el", "en"] as const).map((loc) => {
                  const active = inviteLocale === loc;
                  return (
                    <button
                      key={loc}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        setInviteLocale(loc);
                        setInviteLocaleTouched(true);
                      }}
                      className="pill"
                    >
                      {t(`admin.invite.localeOption.${loc}`)}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {inviteFeedback && (
          <div
            role={inviteFeedback.tone === "error" ? "alert" : "status"}
            className={`rounded-[12px] px-3.5 py-2.5 text-footnote ${
              inviteFeedback.tone === "success"
                ? "bg-positive/[0.12] text-positive"
                : inviteFeedback.tone === "warn"
                  ? "bg-warning/[0.12] text-warning"
                  : "bg-danger/[0.12] text-danger-text"
            }`}
          >
            <p>{inviteFeedback.text}</p>
            {inviteFeedback.diagnostic && (
              <p className="mt-1.5 break-words font-mono text-caption text-label-2">
                {t("requests.diagnosticLabel")}: {inviteFeedback.diagnostic}
              </p>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3 pt-1">
          <button
            type="submit"
            disabled={inviting || !inviteIdentifier.trim()}
            className="btn btn-sm btn-filled gap-1.5"
          >
            {inviting ? (
              <Spinner className="h-4 w-4" />
            ) : (
              <SendIcon className="h-4 w-4" />
            )}
            <span>
              {inviting ? t("admin.invite.sendingBtn") : t("admin.invite.submitBtn")}
            </span>
          </button>

          {emailConfigured &&
            (inviteEmail.trim().includes("@") ||
              inviteIdentifier.trim().includes("@")) && (
              <button
                type="button"
                disabled={inviting}
                onClick={() => void submitInvite("emailOnly")}
                className="btn btn-sm btn-gray"
              >
                {t("admin.invite.emailOnlyBtn")}
              </button>
            )}
        </div>
      </form>
    </section>
  );
});

const UserRow = memo(function UserRow({
  item,
  lang,
  updating,
  onToggleCanRequest,
}: {
  item: AdminUser;
  lang: "el" | "en";
  updating: boolean;
  onToggleCanRequest: (target: AdminUser, next: boolean) => void;
}) {
  const { t } = useTranslation();

  return (
    <li className="row flex-col items-stretch justify-between gap-3 py-3 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        <p className="flex min-w-0 flex-wrap items-center gap-2 text-body text-label">
          <span className="min-w-0 whitespace-normal break-words font-medium">{item.username}</span>
          {item.role === "admin" && (
            <span className="tag tag-orange">{t("account.owner")}</span>
          )}
        </p>
        <p className="min-w-0 whitespace-normal break-words text-footnote text-label-2">
          {t("admin.lastSeen")}: {formatDateOnly(item.last_seen_at, lang)}
        </p>
        <div className="mt-2 flex flex-wrap gap-1">
          {(
            [
              { key: "tautulli", label: "Tautulli" },
              { key: "pulsarr", label: "Pulsarr" },
              { key: "plex_token", label: "Plex" },
            ] as const
          ).map(({ key, label }) => {
            const isLinked = Boolean(item.linked[key]);
            const linkedStatus = isLinked
              ? t("admin.linkedState.linked")
              : t("admin.linkedState.unlinked");
            return (
              <span
                key={key}
                title={`${label} — ${linkedStatus}`}
                className={`tag px-2 ${isLinked ? "tag-green" : "tag-gray"}`}
              >
                {isLinked ? (
                  <CheckIcon className="h-3 w-3 shrink-0 [stroke-width:2.6]" />
                ) : (
                  <XIcon className="h-3 w-3 shrink-0 opacity-70 [stroke-width:2.2]" />
                )}
                <span>{label}</span>
                <span className="sr-only"> — {linkedStatus}</span>
              </span>
            );
          })}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2.5">
        <span className="text-footnote text-label-2">
          {t("admin.ops.canRequestLabel")}
        </span>
        <Switch
          checked={item.can_request}
          disabled={updating || item.role === "admin"}
          onChange={(next) => void onToggleCanRequest(item, next)}
          label={`${t("admin.ops.canRequestLabel")} — ${item.username}`}
        />
      </div>
    </li>
  );
});
