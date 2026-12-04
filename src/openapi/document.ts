import { registerHealthDocs } from '../modules/health/health.openapi.js';
import { registerMetaDocs } from '../modules/meta/meta.openapi.js';
import { buildOpenApiDocument, type DocsRegistrar } from './registry.js';

/** Every module that exposes routes adds its registrar here. The document is the API source of truth. */
export const docsRegistrars: DocsRegistrar[] = [registerHealthDocs, registerMetaDocs];

export function createOpenApiDocument(serverUrl?: string) {
  return buildOpenApiDocument(docsRegistrars, serverUrl);
}
