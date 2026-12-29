import { isDeepStrictEqual } from "node:util";
import type { ModelRecord, RemoteModel } from "./types.ts";

export interface SyncOutcome {
  models: ModelRecord[];
  added: string[];
  removed: string[];
  metadataChanged: boolean;
}

/**
 * Merge a complete remote model list into the local list.
 * - Manual models are always kept and merged by ID.
 * - Synced models missing from the complete remote list are removed.
 * - New remote IDs become enabled synced models.
 * - Replace discovered fields as a snapshot, keeping enabled state and overrides.
 */
export function syncModels(local: readonly ModelRecord[], remoteModels: readonly RemoteModel[]): SyncOutcome {
  const remote = new Map<string, RemoteModel["discovered"]>();
  for (const model of remoteModels) {
    const id = model.id.trim();
    if (!id || remote.has(id)) continue;
    const { discovered } = model;
    remote.set(id, discovered && Object.keys(discovered).length ? discovered : undefined);
  }

  const kept: ModelRecord[] = [];
  const removed: string[] = [];
  let metadataChanged = false;
  for (const model of local) {
    const discovered = remote.get(model.id);
    if (!remote.delete(model.id) && !model.manual) {
      removed.push(model.id);
      continue;
    }
    if (isDeepStrictEqual(model.discovered, discovered)) {
      kept.push(model);
      continue;
    }
    metadataChanged = true;
    const updated = { ...model };
    if (discovered) updated.discovered = discovered;
    else delete updated.discovered;
    kept.push(updated);
  }

  const added: string[] = [];
  for (const [id, discovered] of remote) {
    added.push(id);
    const model: ModelRecord = { id, enabled: true, manual: false, params: {} };
    if (discovered) model.discovered = discovered;
    kept.push(model);
  }

  return { models: kept, added, removed, metadataChanged };
}
