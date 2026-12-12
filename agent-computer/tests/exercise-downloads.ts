import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createProfiles } from "../src/profiles";
import { createWorkspace } from "../src/workspace";

export async function exerciseDownloads(
  url: string,
  workspaceDir: string,
  profilesDir: string,
) {
  const profiles = createProfiles(profilesDir, () => undefined, undefined, {
    downloadsDir: join(workspaceDir, "downloads"),
    workspace: createWorkspace(workspaceDir),
  });
  const botId = "bot-dl-e2e";
  try {
    const page = await profiles.page(botId);
    await page.goto(url, { waitUntil: "domcontentloaded" });
    const results = [];
    for (const link of ["csv", "invoice", "invoice", "traversal", "popup"]) {
      const cursor = profiles.downloadCursor(botId);
      await page.click(`#dl-${link}`);
      const deadline = Date.now() + 3000;
      while (
        !profiles.recentDownloads(botId, cursor).length &&
        Date.now() < deadline
      ) {
        await delay(20);
      }
      results.push(await profiles.waitForDownloads(botId, cursor, 3000));
    }
    await profiles.stop(botId);
    return results;
  } finally {
    await profiles.closeAll();
  }
}

if (import.meta.main) {
  const [url, workspaceDir, profilesDir] = process.argv.slice(2);
  const results = await exerciseDownloads(url, workspaceDir, profilesDir);
  await writeFile(join(profilesDir, "results.json"), JSON.stringify(results));
}
