import type { AppPackageRevisionSummary } from "../../../shared/app-packages";
import type {
  AppPackageStorage,
  StoredActiveApprovedAppRow,
  StoredAppPackageRow,
  StoredAppRevisionRow,
} from "./app-package-storage-types";
import { stripSecretsForExport } from "./app-package-validation";

export function createMemoryAppPackageStorage(): AppPackageStorage {
  const apps = new Map<string, StoredAppPackageRow>();
  const revisions = new Map<string, StoredAppRevisionRow[]>();

  const insertRevSync = (revision: StoredAppRevisionRow) => {
    const list = revisions.get(revision.appId) ?? [];
    if (!list.some((item) => item.digest === revision.digest)) {
      list.push({
        ...revision,
        packageJson: stripSecretsForExport(revision.packageJson),
      });
      revisions.set(revision.appId, list);
    }
  };

  return {
    async ensure() {},
    async listApps() {
      return [...apps.values()]
        .map((row) => ({ ...row, oauthScopes: [...row.oauthScopes] }))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    async listActiveApprovedWithCurrentRevision() {
      const result: StoredActiveApprovedAppRow[] = [];
      const sorted = [...apps.values()].sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt),
      );
      for (const row of sorted) {
        if (
          !row.installed ||
          !row.enabled ||
          !row.approvedDigest ||
          row.approvedDigest !== row.currentDigest
        ) {
          continue;
        }
        const rev = (revisions.get(row.id) ?? []).find(
          (item) => item.digest === row.currentDigest,
        );
        if (!rev) continue;
        result.push({
          id: row.id,
          status: row.status,
          installed: row.installed,
          enabled: row.enabled,
          currentDigest: row.currentDigest,
          approvedDigest: row.approvedDigest,
          createdBy: row.createdBy,
          packageJson: rev.packageJson,
        });
      }
      return result;
    },
    async listCurrentRevisions() {
      const map = new Map<string, StoredAppRevisionRow>();
      for (const row of apps.values()) {
        const rev = (revisions.get(row.id) ?? []).find(
          (item) => item.digest === row.currentDigest,
        );
        if (rev) map.set(row.id, rev);
      }
      return map;
    },
    async listAllRevisionSummaries() {
      const grouped = new Map<string, AppPackageRevisionSummary[]>();
      for (const [appId, list] of revisions.entries()) {
        grouped.set(
          appId,
          [...list]
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            .map((rev) => ({
              digest: rev.digest,
              version: rev.version,
              createdAt: rev.createdAt,
              createdBy: rev.createdBy,
              runtimeKind: rev.packageJson.runtime.kind,
              fileCount: rev.packageJson.files.length,
            })),
        );
      }
      return grouped;
    },
    async getApp(id) {
      const found = apps.get(id);
      return found ? { ...found, oauthScopes: [...found.oauthScopes] } : null;
    },
    async upsertApp(row) {
      apps.set(row.id, { ...row, oauthScopes: [...row.oauthScopes] });
    },
    async updateOAuthOnly(id, encryptedOAuth, updatedAt) {
      const latest = apps.get(id);
      if (!latest) return;
      apps.set(id, {
        ...latest,
        encryptedOAuth,
        updatedAt,
      });
    },
    async upsertAppWithRevision(row, revision) {
      // 内存实现先写入版本快照再切换主行，确保并发读绝不会读到缺少 revision 的草稿
      insertRevSync(revision);
      apps.set(row.id, { ...row, oauthScopes: [...row.oauthScopes] });
    },
    async deleteApp(id) {
      revisions.delete(id);
      return apps.delete(id);
    },
    async listRevisions(appId) {
      return [...(revisions.get(appId) ?? [])].sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt),
      );
    },
    async getRevision(appId, digest) {
      return (
        (revisions.get(appId) ?? []).find((rev) => rev.digest === digest) ??
        null
      );
    },
    async insertRevisionIfAbsent(revision) {
      insertRevSync(revision);
    },
  };
}
