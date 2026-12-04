import { Router } from 'express';
import { sendData } from '../../lib/http.js';

export const API_VERSION = 'v1';

export function metaRouter(): Router {
  const router = Router();
  router.get('/', (_req, res) => {
    sendData(res, { name: 'api-blinger', apiVersion: API_VERSION });
  });
  return router;
}
