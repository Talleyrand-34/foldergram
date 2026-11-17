import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  createFingerprint,
  getMediaTypeFromExtension,
  getMimeTypeFromExtension,
  getPreviewRelativePath,
  getThumbnailRelativePath
} from '../src/utils/image-utils.js';

type AppConfigModule = typeof import('../src/config/env.js');
type RepositoriesModule = typeof import('../src/db/repositories.js');
type ModelsModule = typeof import('../src/types/models.js');

type FolderRecord = ModelsModule['FolderRecord'];
type PlaybackStrategy = ModelsModule['PlaybackStrategy'];

/**
 * The eager mode serves the derivatives that the scan made. A video whose
 * preview was never generated - on purpose, because the browser can play the
 * original as it is - must still play: the request is answered with the
 * original instead of an error.
 */
describe.sequential('DERIVATIVE_MODE eager behavior', () => {
  let tempRoot = '';
  let appConfig: AppConfigModule['appConfig'];
  let folderRepository: RepositoriesModule['folderRepository'];
  let imageRepository: RepositoriesModule['imageRepository'];
  let maintenanceRepository: RepositoriesModule['maintenanceRepository'];
  let baseUrl = '';
  let servers: Array<import('node:http').Server> = [];

  async function startServer(): Promise<string> {
    const { createApp } = await import('../src/app.js');
    const app = createApp();
    const server = await new Promise<import('node:http').Server>((resolve) => {
      const started = app.listen(0, () => resolve(started));
    });
    servers.push(server);
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    return `http://127.0.0.1:${port}`;
  }

  async function createIndexedMedia(
    folder: FolderRecord,
    filename: string,
    mtimeMs: number,
    playbackStrategy: PlaybackStrategy,
    options: { mediaType?: 'image' | 'video'; width?: number; height?: number } = {}
  ) {
    const relativePath = `${folder.folder_path}/${filename}`;
    const absolutePath = path.join(appConfig.galleryRoot, relativePath);
    const extension = path.extname(filename).toLowerCase();
    const mediaType = options.mediaType ?? getMediaTypeFromExtension(extension);
    const fileSize = 2_048 + mtimeMs;

    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, `source:${relativePath}`);

    return await imageRepository.upsert({
      folderId: folder.id,
      filename,
      extension,
      relativePath,
      absolutePath,
      fileSize,
      width: options.width ?? (mediaType === 'video' ? 1080 : 1600),
      height: options.height ?? (mediaType === 'video' ? 1920 : 1200),
      mediaType,
      mimeType: getMimeTypeFromExtension(extension),
      durationMs: mediaType === 'video' ? 5_000 : null,
      isAnimated: false,
      fingerprint: createFingerprint(relativePath, fileSize, mtimeMs),
      mtimeMs,
      firstSeenAt: '2026-01-01T00:00:00.000Z',
      sortTimestamp: mtimeMs,
      takenAt: mtimeMs,
      takenAtSource: 'mtime',
      exifJson: mediaType === 'image' ? '{}' : null,
      thumbnailPath: getThumbnailRelativePath(relativePath),
      previewPath: getPreviewRelativePath(relativePath, mediaType),
      playbackStrategy
    });
  }

  function encodeRelativePath(relativePath: string): string {
    return relativePath.split('/').map((segment) => encodeURIComponent(segment)).join('/');
  }

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'insta-static-derivatives-'));

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DERIVATIVE_MODE', 'eager');
    vi.stubEnv('DATA_ROOT', path.join(tempRoot, 'data'));
    vi.stubEnv('GALLERY_ROOT', path.join(tempRoot, 'gallery'));
    vi.stubEnv('DB_DIR', path.join(tempRoot, 'db'));
    vi.stubEnv('THUMBNAILS_DIR', path.join(tempRoot, 'thumbnails'));
    vi.stubEnv('PREVIEWS_DIR', path.join(tempRoot, 'previews'));

    vi.resetModules();

    ({ appConfig } = await import('../src/config/env.js'));
    ({ folderRepository, imageRepository, maintenanceRepository } = await import('../src/db/repositories.js'));
    await (await import('../src/db/repositories.js')).initRepositories();
    await maintenanceRepository.resetLibraryIndex();

    await Promise.all([
      fs.mkdir(appConfig.galleryRoot, { recursive: true }),
      fs.mkdir(appConfig.thumbnailsDir, { recursive: true }),
      fs.mkdir(appConfig.previewsDir, { recursive: true })
    ]);

    baseUrl = await startServer();
  });

  afterAll(async () => {
    for (const server of servers) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    servers = [];
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('serves a video whose preview was never generated from the original', async () => {
    const folder = await folderRepository.upsert({ slug: 'clips', name: 'Clips', folderPath: 'clips' });
    const video = await createIndexedMedia(folder, 'clip.mp4', 1_000, 'original', {
      mediaType: 'video',
      width: 1_280,
      height: 720
    });

    const response = await fetch(`${baseUrl}/previews/${encodeRelativePath(video.preview_path)}`, {
      redirect: 'manual'
    });

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(`/api/originals/${video.id}`);
  });

  it('serves the original when the browser follows the redirect', async () => {
    const folder = await folderRepository.upsert({ slug: 'clips2', name: 'Clips2', folderPath: 'clips2' });
    const video = await createIndexedMedia(folder, 'clip.mp4', 1_100, 'original', {
      mediaType: 'video',
      width: 1_280,
      height: 720
    });

    const response = await fetch(`${baseUrl}/previews/${encodeRelativePath(video.preview_path)}`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('video/mp4');
    expect(await response.text()).toBe(`source:${video.relative_path}`);
  });

  it('answers a missing image preview with a 404 instead of a server error', async () => {
    const folder = await folderRepository.upsert({ slug: 'photos', name: 'Photos', folderPath: 'photos' });
    const image = await createIndexedMedia(folder, 'photo.jpg', 1_200, 'preview', { mediaType: 'image' });

    const response = await fetch(`${baseUrl}/previews/${encodeRelativePath(image.preview_path)}`);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ message: 'Derivative not found.' });
  });

  it('answers a missing thumbnail with a 404 instead of a server error', async () => {
    const folder = await folderRepository.upsert({ slug: 'thumbs', name: 'Thumbs', folderPath: 'thumbs' });
    const image = await createIndexedMedia(folder, 'photo.jpg', 1_300, 'preview', { mediaType: 'image' });

    const response = await fetch(`${baseUrl}/thumbnails/${encodeRelativePath(image.thumbnail_path)}`);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ message: 'Derivative not found.' });
  });

  it('still serves the derivatives that are on disk', async () => {
    const folder = await folderRepository.upsert({ slug: 'ondisk', name: 'OnDisk', folderPath: 'ondisk' });
    const image = await createIndexedMedia(folder, 'photo.jpg', 1_400, 'preview', { mediaType: 'image' });

    const previewAbsolutePath = path.join(appConfig.previewsDir, image.preview_path);
    await fs.mkdir(path.dirname(previewAbsolutePath), { recursive: true });
    await fs.writeFile(previewAbsolutePath, 'image-preview');

    const response = await fetch(`${baseUrl}/previews/${encodeRelativePath(image.preview_path)}`);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=604800, immutable');
    expect(await response.text()).toBe('image-preview');
  });

  it('rejects a traversal attempt with a 400 response', async () => {
    const response = await fetch(`${baseUrl}/previews/..%2F..%2Foutside.webp`);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message: 'Invalid derivative path.' });
  });
});
