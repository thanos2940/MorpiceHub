import type {
  AdminApprovalItem,
  DownloadItem,
  SharedMutationItem,
} from "../../api";

export type Tab =
  | "escalations"
  | "approvals"
  | "downloads"
  | "streams"
  | "quotas"
  | "users"
  | "mutations"
  | "requests"
  | "integrations";

export type LazyTab = Exclude<Tab, "escalations">;

export type PendingAdminConfirm =
  | {
      kind: "reject_approval";
      item: AdminApprovalItem;
      note: string;
      onConfirm: (onError: (message: string) => void) => Promise<boolean>;
    }
  | {
      kind: "blocklist_download";
      item: DownloadItem;
      cleanTitle: string;
      onConfirm: (onError: (message: string) => void) => Promise<boolean>;
    }
  | {
      kind: "revert_mutation";
      item: SharedMutationItem;
      onConfirm: (onError: (message: string) => void) => Promise<boolean>;
    };
