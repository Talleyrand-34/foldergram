/**
 * AI Analysis plugin — entrypoint.
 *
 * The queue's behaviour is a setting (config.queue), not an environment
 * variable:
 *
 *   - `manual`   — nothing is queued automatically; the operator asks, per
 *                  video or per folder.
 *   - `auto`     — a video is queued when it is indexed, and the reconciler
 *                  keeps the queue in step with the library.
 *   - `backfill` — `auto`, plus the whole library is swept at boot.
 *
 * Whatever the mode, the status endpoint says how much of the library has
 * not been analysed yet, so a queue that goes idle can never look like a
 * queue that is merely busy.
 *
 *   GET  /api/plugins/ai-analysis/status                  → overall progress
 *   GET  /api/plugins/ai-analysis/search?q=...            → search analyzed videos
 *   POST /api/plugins/ai-analysis/analyze/:imageId[?force] → enqueue one video
 *   POST /api/plugins/ai-analysis/analyze-folder/:folderId[?force] → enqueue all videos in a folder
 *   POST /api/plugins/ai-analysis/auto-backfill            → enqueue everything the library still needs
 *
 * The worker subscribes to `video.indexed` itself, and only when the policy
 * says the queue is automatic — see worker.ts.
 *
 * Set AI_ANALYSIS_ENABLED=0 to disable the plugin entirely (worker + routes).
 */

import { registerRoutes } from "./api.js";
import { startBackgroundWorker } from "./worker.js";
import { getPauseState, getRateLimitState } from "./worker.js";
import {
  addDomainNode,
  applyCanonicalization,
  deleteDomain,
  getAnalysisStats,
  getDistinctFolderIdsWithPendingOrUnanalyzedVideos,
  getDistinctLanguages,
  getDomainEdges,
  getExistingDomainsForCanonicalization,
  getExistingLanguagesForCanonicalization,
  getFolderRollup,
  getFoldersWithRollup,
  getTopDomains,
  getVideoStats,
  getVideosForDomain,
  listPendingSynonyms,
  markFolderUnanalyzedAsPending,
  recordPendingSynonym,
  registerNewDomain,
  renameDomain,
  resolvePendingSynonym,
  touchExistingDomain,
  updateDomainDescription,
  updateFolderRollupOverride,
} from "./storage.js";

import type { Plugin } from "../../../server/dist/plugins/types.js";

const plugin: Plugin = {
  manifest: {
    name: "ai-analysis",
    version: "0.1.0",
    hooks: ["video.indexed"], // documented; not subscribed by default
    requireAuth: true,
  },

  async register(ctx) {
    if (process.env.AI_ANALYSIS_ENABLED === "0") {
      ctx.log("disabled via AI_ANALYSIS_ENABLED=0");
      return;
    }

    // The worker starts the loop, subscribes the `video.indexed` hook
    // according to the queue's policy, and runs the first sweep of the
    // library.
    startBackgroundWorker(ctx);
    registerRoutes(ctx);
    ctx.log("ready");
  },
};

export default plugin;

/**
 * Named exports exposed for the host server to call into. The plugin
 * loader attaches this object to the plugin's LoadedPlugin.exposes so
 * the server's main router can pull stats / knowledge queries without
 * reaching into the plugin's internals.
 */
export const exposes = {
  getAnalysisStats,
  getVideoStats,
  getFolderRollup,
  getFoldersWithRollup,
  getTopDomains,
  getDomainEdges,
  getDistinctLanguages,
  getVideosForDomain,
  getDistinctFolderIdsWithPendingOrUnanalyzedVideos,
  markFolderUnanalyzedAsPending,
  getRateLimitState,
  getPauseState,
  updateFolderRollupOverride,
  addDomainNode,
  renameDomain,
  deleteDomain,
  updateDomainDescription,
  getExistingDomainsForCanonicalization,
  getExistingLanguagesForCanonicalization,
  registerNewDomain,
  touchExistingDomain,
  applyCanonicalization,
  recordPendingSynonym,
  listPendingSynonyms,
  resolvePendingSynonym,
};
