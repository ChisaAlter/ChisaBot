import type {
  AppPackageRevisionSummary,
  AppPackageStatus,
  ChisaAppPackage,
} from "../../../shared/app-packages";
import type { Database } from "../db/client";

export type StoredAppPackageRow = {
  id: string;
  status: AppPackageStatus;
  installed: boolean;
  enabled: boolean;
  currentDigest: string;
  approvedDigest: string | null;
  encryptedConfig: string | null;
  encryptedOAuth: string | null;
  oauthScopes: string[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type StoredAppRevisionRow = {
  appId: string;
  digest: string;
  version: string;
  packageJson: ChisaAppPackage;
  createdBy: string;
  createdAt: string;
};

export type SealedOAuthTokens = {
  accessToken?: string;
  refreshToken?: string;
  tokenType?: string;
  expiresAt?: string | null;
  scope?: string;
  headerName?: string;
  updatedAt: string;
};

export type StoredActiveApprovedAppRow = {
  id: string;
  status: AppPackageStatus;
  installed: boolean;
  enabled: boolean;
  currentDigest: string;
  approvedDigest: string;
  createdBy: string;
  packageJson: ChisaAppPackage;
};

export type ActiveApprovedAppTurnRecord = {
  id: string;
  status: AppPackageStatus;
  installed: true;
  enabled: true;
  needsReview: false;
  currentDigest: string;
  approvedDigest: string;
  createdBy: string;
  version: string;
  name: ChisaAppPackage["name"];
  runtime: ChisaAppPackage["runtime"];
  skills: ChisaAppPackage["skills"];
  files: ChisaAppPackage["files"];
};

export type AppPackageStorage = {
  ensure(): Promise<void>;
  listApps(): Promise<StoredAppPackageRow[]>;
  /** 单条 SQL 联合查询：仅返回已安装、已启用且 approved_digest === current_digest 的当前版本（不查历史版本、不查/不解密凭据）。 */
  listActiveApprovedWithCurrentRevision?(): Promise<
    StoredActiveApprovedAppRow[]
  >;
  /** 批量查询全部应用的当前版本快照（跳过历史版本大体积 package_json）。 */
  listCurrentRevisions?(): Promise<Map<string, StoredAppRevisionRow>>;
  /** 批量投影全部历史版本轻量摘要（runtimeKind + fileCount），不回传 package_json 全量正文。 */
  listAllRevisionSummaries?(): Promise<
    Map<string, AppPackageRevisionSummary[]>
  >;
  getApp(id: string): Promise<StoredAppPackageRow | null>;
  upsertApp(row: StoredAppPackageRow): Promise<void>;
  /** 仅定向更新 OAuth 密文与更新时间，防止刷新期间覆盖并发 disable() 或新草稿提交。 */
  updateOAuthOnly(
    id: string,
    encryptedOAuth: string | null,
    updatedAt: string,
  ): Promise<void>;
  /** 原子写入应用行与不可变版本快照（避免并发读取见到缺少对应 revision 的中间态）。 */
  upsertAppWithRevision(
    row: StoredAppPackageRow,
    revision: StoredAppRevisionRow,
    isUpdate: boolean,
  ): Promise<void>;
  deleteApp(id: string): Promise<boolean>;
  listRevisions(appId: string): Promise<StoredAppRevisionRow[]>;
  getRevision(
    appId: string,
    digest: string,
  ): Promise<StoredAppRevisionRow | null>;
  insertRevisionIfAbsent(revision: StoredAppRevisionRow): Promise<void>;
};

export type AppPackageDatabase = {
  $client: Pick<Database["$client"], "unsafe"> & {
    begin?: Database["$client"]["begin"];
  };
};
