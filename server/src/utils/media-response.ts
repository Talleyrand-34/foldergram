import { authService } from '../services/auth-service.js';

type HeaderResponse = {
  setHeader(name: string, value: string): void;
};

export function applyProtectedMediaHeaders(response: HeaderResponse): void {
  if (authService.isEnabled()) {
    response.setHeader('Cache-Control', 'private, max-age=604800, immutable');
    response.setHeader('Vary', 'Cookie');
    return;
  }

  response.setHeader('Cache-Control', 'public, max-age=604800, immutable');
}

export function applyDerivativeErrorHeaders(response: HeaderResponse): void {
  response.setHeader('Cache-Control', 'no-store');

  if (authService.isEnabled()) {
    response.setHeader('Vary', 'Cookie');
  }
}

export function createProtectedStaticOptions(options: { fallthrough?: boolean } = {}) {
  return {
    // The misses are answered by the route behind the static handler, so the
    // handler has to let them through instead of turning them into an error.
    fallthrough: options.fallthrough ?? false,
    setHeaders(response: HeaderResponse) {
      applyProtectedMediaHeaders(response);
    }
  };
}
