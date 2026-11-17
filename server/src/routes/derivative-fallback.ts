import type express from 'express';

import { imageRepository } from '../db/repositories.js';
import { applyDerivativeErrorHeaders } from '../utils/media-response.js';
import { normalizePath, safeJoin } from '../utils/path-utils.js';

/**
 * The shared answer to "the browser asked for a derivative that is not on
 * disk".
 *
 * Both derivative modes need it, and they have to answer the same way:
 *
 * - **lazy** generates the derivative on the spot, and a video is never
 *   generated on the spot (a transcode would block the browser for the
 *   length of the encode) - it is answered with the original instead;
 * - **eager** has nothing to generate, so the same answer is the only one.
 *
 * The rule that matters for playback: a video whose preview was never
 * generated - on purpose, because the browser can play the original as it
 * is - must still play. The original is served with a redirect, and the
 * browser streams it with range requests.
 */

/** Which derivative a request is about. */
export type DerivativeKind = 'thumbnail' | 'preview';

/** The path the browser asked for, relative to the derivative root. */
export function getRequestedPath(request: express.Request): string | null {
  const rawPath = request.params.path;
  const relativePath = Array.isArray(rawPath) ? rawPath.join('/') : rawPath ?? '';
  const normalizedPath = normalizePath(relativePath).replace(/^\/+/, '');

  return normalizedPath.length > 0 ? normalizedPath : null;
}

/** The absolute path of a derivative, or null when the path escapes the root. */
export function resolveDerivativePath(rootDir: string, requestedPath: string): string | null {
  try {
    return safeJoin(rootDir, requestedPath);
  } catch {
    return null;
  }
}

/** The index row that owns a derivative path, if the library knows it. */
export async function findDerivativeOwner(
  kind: DerivativeKind,
  requestedPath: string
): Promise<{ id: number; mediaType: string } | null> {
  const imageRecord =
    kind === 'thumbnail'
      ? await imageRepository.getByThumbnailPath(requestedPath)
      : await imageRepository.getByPreviewPath(requestedPath);

  if (!imageRecord) {
    return null;
  }

  return { id: imageRecord.id, mediaType: imageRecord.media_type };
}

/**
 * The URL the original of a video is served from, when the derivative that
 * was asked for is a video preview.
 *
 * A video whose preview is missing is served from the original: the browser
 * plays it whatever the codec is, and the original is streamed with range
 * requests, so there is nothing to wait for.
 */
export function originalMediaRedirect(owner: { id: number; mediaType: string }): string | null {
  return owner.mediaType === 'video' ? `/api/originals/${owner.id}` : null;
}

/**
 * Answer a request for a derivative that is not on disk.
 *
 * The lookup is by the derivative path in the index, which is why it is
 * cheap: the path is indexed (`0023_preview_path_index.sql`).
 */
export async function serveMissingDerivative(
  request: express.Request,
  response: express.Response,
  kind: DerivativeKind,
  rootDir: string
): Promise<void> {
  const requestedPath = getRequestedPath(request);
  if (!requestedPath) {
    applyDerivativeErrorHeaders(response);
    response.status(400).json({ message: 'Invalid derivative path.' });
    return;
  }

  // A path that leaves the derivative root is refused before it reaches the
  // index, the same way the lazy route refuses it.
  if (!resolveDerivativePath(rootDir, requestedPath)) {
    applyDerivativeErrorHeaders(response);
    response.status(400).json({ message: 'Invalid derivative path.' });
    return;
  }

  const owner = await findDerivativeOwner(kind, requestedPath);
  if (!owner) {
    applyDerivativeErrorHeaders(response);
    response.status(404).json({ message: 'Derivative not found.' });
    return;
  }

  const redirect = kind === 'preview' ? originalMediaRedirect(owner) : null;
  if (redirect) {
    response.redirect(302, redirect);
    return;
  }

  applyDerivativeErrorHeaders(response);
  response.status(404).json({ message: 'Derivative not found.' });
}
