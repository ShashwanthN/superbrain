/**
 * Synchronizes group feeds via POST /changes, strictly one run per hub at a time.
 */

import hubsService from './hubs';
import localDb from './localDb';
import { planChangesReply } from './groupLogic';
import groupPrefsService from './groupPrefs';

const MAX_PAGES_PER_SYNC = 25;

class GroupSyncService {
  private inFlightByHub = new Map<string, Promise<boolean>>();

  /**
   * Run POST /changes for one hub until `more` is false (or cap reached).
   * Guarantees only one /changes loop runs per hub at a time.
   * Returns true if any page was applied.
   */
  public syncHubChanges(hubOrigin: string): Promise<boolean> {
    const existing = this.inFlightByHub.get(hubOrigin);
    if (existing) return existing;

    const run = this.runSync(hubOrigin).finally(() => {
      this.inFlightByHub.delete(hubOrigin);
    });
    this.inFlightByHub.set(hubOrigin, run);
    return run;
  }

  private async runSync(hubOrigin: string): Promise<boolean> {
    const client = hubsService.getClient(hubOrigin);
    let appliedAny = false;
    let droppedAny = false;

    for (let page = 0; page < MAX_PAGES_PER_SYNC; page++) {
      const [existingGroups, existingCursors] = await Promise.all([
        localDb.getHubGroups(hubOrigin),
        localDb.getHubGroupCursors(hubOrigin),
      ]);
      const reply = await client.getChanges(existingCursors);
      // Signed out while the request ran: don't bring the hub's data back
      if (!(await hubsService.isSignedInTo(hubOrigin))) return appliedAny;
      const plan = planChangesReply(
        reply,
        existingGroups.map(g => g.id),
        existingCursors,
      );

      await localDb.applyHubChangesPage(hubOrigin, plan);
      appliedAny = true;
      if (plan.droppedGroupIds.length > 0) {
        droppedAny = true;
      }

      if (!plan.shouldContinue) break;
    }

    if (droppedAny || appliedAny) {
      await groupPrefsService.publishShareTargets();
    }
    return appliedAny;
  }

  public async syncAllHubs(): Promise<void> {
    const hubs = await hubsService.loadHubs();
    await Promise.all(
      hubs.map(hub =>
        this.syncHubChanges(hub.origin).catch(err => {
          console.warn(`Changes sync failed for ${hub.origin}:`, err);
        }),
      ),
    );
  }
}

const groupSyncService = new GroupSyncService();
export default groupSyncService;
