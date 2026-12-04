import { writeFileSync } from 'node:fs';
import { createOpenApiDocument } from '../src/openapi/document.js';

// Writes the OpenAPI 3.1 contract to docs/openapi.json (for client generation and review).
const document = createOpenApiDocument();
writeFileSync(new URL('../docs/openapi.json', import.meta.url), `${JSON.stringify(document, null, 2)}\n`);
process.stdout.write('Wrote docs/openapi.json\n');
