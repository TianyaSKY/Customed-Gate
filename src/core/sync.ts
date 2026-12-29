import type { ModelRecord } from "./types.ts";
import { uniqueStrings } from "./util.ts";

export interface SyncOutcome {
  models: ModelRecord[];
  added: string[];
  removed: string[];
}

/**
 * Merge a complete remote model ID list into the local list.
 * - Manual models are always kept and merged by ID.
 * - Synced models missing from the complete remote list are removed.
 * - New remote IDs become enabled synced models.
 * - Existing records keep enabled state and parameter overrides untouched.
 */
export function syncModels(local: readonly ModelRecord[], remoteIds: readonly string[]): SyncOutcome {
  const remote = uniqueStrings(remoteIds.map((id) => id.trim()).filter(Boolean));
  const remoteSet = new Set(remote);
  const localIds = new Set(local.map((model) => model.id));

  const kept: ModelRecord[] = [];
  const removed: string[] = [];
  for (const model of local) {
    if (model.manual) {
      kept.push(model);
      continue;
    }
    if (remoteSet.has(model.id)) {
      kept.push(model);
    } else {
      removed.push(model.id);
    }
  }

  const added: string[] = [];
  for (const id of remote) {
    if (!localIds.has(id)) {
      added.push(id);
      kept.push({ id, enabled: true, manual: false, params: {} });
    }
  }

  return { models: kept, added, removed };
}
