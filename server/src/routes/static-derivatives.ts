import express from 'express';

import { appConfig } from '../config/env.js';
import { serveMissingDerivative } from './derivative-fallback.js';

/**
 * The eager-mode derivative route.
 *
 * In eager mode the derivatives are made during the scan, so the route is
 * `express.static` and nothing else. But a video whose preview was never
 * generated is not an error: the direct-playback policy skips the preview on
 * purpose for the videos the browser can play as they are, and the browser
 * still asks for that preview URL.
 *
 * `express.static` answers a missing file with an error, and the app's error
 * handler turns that into a 500 with a JSON body - the `<video>` element
 * gets JSON instead of a video and the media never plays.
 *
 * So this router sits behind the static handler and answers the misses: a
 * video is served from the original, anything else is a 404. The static
 * handler is mounted with `fallthrough: true` so that a file that *is* on
 * disk is served by it, with its range support and its cache headers, and
 * only the misses reach this router.
 */

function createStaticDerivativesRouter(kind: 'thumbnail' | 'preview'): express.Router {
  const router = express.Router();
  const rootDir = kind === 'thumbnail' ? appConfig.thumbnailsDir : appConfig.previewsDir;

  router.get('/*path', async (request, response) => {
    await serveMissingDerivative(request, response, kind, rootDir);
  });

  return router;
}

export const staticThumbnailsRouter = createStaticDerivativesRouter('thumbnail');
export const staticPreviewsRouter = createStaticDerivativesRouter('preview');
