import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import express from 'express';

import { appConfig, repositoryRoot } from './config/env.js';
import { requireApiAuthentication, requireMediaAuthentication } from './middleware/auth-protection.js';
import { requireTrustedMutationRequest } from './middleware/csrf-protection.js';
import { blockPublicDemoMutations } from './middleware/public-demo-mode.js';
import { recordHttpRequest, resolveRoute, startHttpRequestSpan } from './observability/http-telemetry.js';
import { apiRouter } from './routes/api.js';
import { authService } from './services/auth-service.js';
import { log } from './services/log-service.js';
import { metricsService } from './services/metrics-service.js';
import { lazyThumbnailsRouter, lazyPreviewsRouter } from './routes/lazy-derivatives.js';
import { staticThumbnailsRouter, staticPreviewsRouter } from './routes/static-derivatives.js';
import { createProtectedStaticOptions } from './utils/media-response.js';

export function applyApiNoStoreHeaders(response: Pick<express.Response, 'setHeader'>) {
  authService.setNoStoreHeaders(response as express.Response);
  if (authService.isEnabled()) {
    response.setHeader('Vary', 'Cookie');
  }
}

export function createApp() {
  const app = express();

  app.use(express.json());

  // Plugin routes may accept a raw text/plain body (the instagram-sync
  // plugin's cookie upload posts the Netscape cookie file verbatim).
  // express.json() only parses application/json, so without this the body
  // arrives as undefined. Scoped to the plugin mount point and bounded, so
  // it cannot be used to push an unbounded payload at the server.
  app.use('/api/plugins', express.text({ type: 'text/plain', limit: '256kb' }));

  if (appConfig.derivativeMode === 'lazy') {
    app.use('/thumbnails', requireMediaAuthentication, lazyThumbnailsRouter);
    app.use('/previews', requireMediaAuthentication, lazyPreviewsRouter);
  } else {
    // The static handler answers the files that are on disk. The routers
    // behind it answer the misses: a video whose preview was never generated
    // is served from the original, so the media plays instead of failing.
    app.use(
      '/thumbnails',
      requireMediaAuthentication,
      express.static(appConfig.thumbnailsDir, createProtectedStaticOptions({ fallthrough: true })),
      staticThumbnailsRouter
    );
    app.use(
      '/previews',
      requireMediaAuthentication,
      express.static(appConfig.previewsDir, createProtectedStaticOptions({ fallthrough: true })),
      staticPreviewsRouter
    );
  }

  app.use('/api', (request, response, next) => {
    applyApiNoStoreHeaders(response);
    const startedAt = performance.now();
    // The span is opened here and the request runs inside it, so the queries
    // that run during the request become its children in the trace.
    const span = startHttpRequestSpan(request.method, request.path, next);
    response.on('finish', () => {
      const elapsed = Math.round(performance.now() - startedAt);
      metricsService.recordRequest(request.method, request.path, response.statusCode, elapsed);
      const route = resolveRoute(request, '/api');
      recordHttpRequest({
        method: request.method,
        route,
        statusCode: response.statusCode,
        elapsedMs: elapsed
      });
      span.finish(route, response.statusCode, elapsed);
      const meta = { status: response.statusCode, elapsed: `${elapsed}ms` };
      if (response.statusCode >= 500) {
        log.error(`${request.method} ${request.path}`, meta);
      } else {
        log.info(`${request.method} ${request.path}`, meta);
      }
    });
  });
  app.use('/api', blockPublicDemoMutations, requireTrustedMutationRequest, requireApiAuthentication, apiRouter);
  app.get('/api/metrics', requireApiAuthentication, (_request, response) => {
    response.json(metricsService.getSummary());
  });
  app.post('/api/metrics/reset', requireApiAuthentication, (_request, response) => {
    metricsService.reset();
    response.json({ ok: true });
  });

  if (appConfig.nodeEnv === 'production') {
    const clientDist = path.join(repositoryRoot, 'client', 'dist');
    if (fs.existsSync(clientDist)) {
      app.use(express.static(clientDist));
      app.get(/^(?!\/api|\/thumbnails|\/previews).*/, (_request, response) => {
        response.sendFile(path.join(clientDist, 'index.html'));
      });
    }
  }

  app.use((error: unknown, _request: express.Request, response: express.Response, next: express.NextFunction) => {
    if (response.headersSent) {
      next(error);
      return;
    }

    const message = error instanceof Error ? error.message : 'Unexpected server error';
    log.error('Unhandled request error', error instanceof Error ? error.stack : message);
    response.status(500).json({ message });
  });

  return app;
}
