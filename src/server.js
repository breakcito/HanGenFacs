'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const { parseUblDocument } = require('./ublParser');
const { SunatError } = require('./sunat/errors');
const {
  lookupDocument,
  closeSharedBrowser,
  VALID_STRATEGIES,
} = require('./sunat/lookupOrchestrator');

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENT_LOOKUPS = 2;

const SUNAT_ERROR_STATUS_MAP = {
  captcha_required: 423,
  invalid_credentials: 401,
  not_found: 404,
  sunat_unavailable: 502,
  gre_wizard_unavailable: 502,
};

function mapSunatErrorToStatus(code) {
  return SUNAT_ERROR_STATUS_MAP[code] || 500;
}

function defaultLog(level, payload) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    service: 'getfacs',
    ...payload,
  };
  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else {
    console.log(line);
  }
}

function sendJson(res, statusCode, body) {
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(json),
  });
  res.end(json);
}

function readJsonBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        const err = new Error('Payload too large');
        err.statusCode = 413;
        err.code = 'payload_too_large';
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('El cuerpo JSON debe ser un objeto.');
          err.statusCode = 400;
          err.code = 'invalid_json';
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('JSON inválido.');
        err.statusCode = 400;
        err.code = 'invalid_json';
        reject(err);
      }
    });

    req.on('error', (err) => reject(err));
  });
}

function timingSafeMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractApiKey(req) {
  const headerKey = req.headers['x-api-key'];
  if (typeof headerKey === 'string' && headerKey.trim()) {
    return headerKey.trim();
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match && match[1]) {
      return match[1].trim();
    }
  }
  return '';
}

function validateLookupPayload(body) {
  const errors = {};
  const credentials = body.credentials;
  const document = body.document;
  const strategy = body.strategy === undefined ? 'auto' : body.strategy;

  if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
    errors.credentials = 'Se requiere el objeto credentials.';
  } else {
    if (typeof credentials.ruc !== 'string' || !/^\d{11}$/.test(credentials.ruc.trim())) {
      errors['credentials.ruc'] = 'Debe ser un RUC válido de 11 dígitos.';
    }
    if (typeof credentials.sol_user !== 'string' || !credentials.sol_user.trim()) {
      errors['credentials.sol_user'] = 'Usuario SOL requerido.';
    }
    if (typeof credentials.sol_pass !== 'string' || !credentials.sol_pass) {
      errors['credentials.sol_pass'] = 'Clave SOL requerida.';
    }
  }

  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    errors.document = 'Se requiere el objeto document.';
  } else {
    if (
      typeof document.supplier_ruc !== 'string' ||
      !/^\d{11}$/.test(document.supplier_ruc.trim())
    ) {
      errors['document.supplier_ruc'] = 'Debe ser un RUC de emisor de 11 dígitos.';
    }
    if (typeof document.type_code !== 'string' || !/^\d{2}$/.test(document.type_code.trim())) {
      errors['document.type_code'] = 'Debe ser un código de tipo de documento de 2 dígitos.';
    }
    if (
      typeof document.series !== 'string' ||
      !/^[A-Za-z0-9]{1,6}$/.test(document.series.trim())
    ) {
      errors['document.series'] = 'Serie de comprobante inválida.';
    }
    const corrStr =
      document.correlative !== undefined && document.correlative !== null
        ? String(document.correlative).trim()
        : '';
    if (!/^\d{1,10}$/.test(corrStr)) {
      errors['document.correlative'] = 'Correlativo numérico inválido.';
    }
    if (
      document.issue_date !== undefined &&
      document.issue_date !== null &&
      document.issue_date !== '' &&
      (typeof document.issue_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(document.issue_date.trim()))
    ) {
      errors['document.issue_date'] = 'Formato de fecha inválido (esperado YYYY-MM-DD).';
    }
  }

  if (typeof strategy !== 'string' || !VALID_STRATEGIES.has(strategy)) {
    errors.strategy = 'Estrategia inválida. Valores permitidos: auto, gre_wizard, cpe_recibidos.';
  }

  if (Object.keys(errors).length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    value: {
      credentials: {
        ruc: credentials.ruc.trim(),
        sol_user: credentials.sol_user.trim(),
        sol_pass: credentials.sol_pass,
      },
      document: {
        supplier_ruc: document.supplier_ruc.trim(),
        type_code: document.type_code.trim(),
        series: document.series.trim().toUpperCase(),
        correlative: String(document.correlative).trim(),
        ...(document.issue_date ? { issue_date: document.issue_date.trim() } : {}),
      },
      strategy,
    },
  };
}

/**
 * Create the HTTP request handler for getfacs.
 * @param {{
 *   apiKey?: string,
 *   maxConcurrent?: number,
 *   lookupFn?: typeof lookupDocument,
 *   logger?: (level: string, payload: object) => void,
 * }} [options]
 */
function createApp(options = {}) {
  const configuredApiKey =
    options.apiKey !== undefined ? options.apiKey : process.env.GETFACS_API_KEY || '';
  const maxConcurrent = Number(
    options.maxConcurrent !== undefined
      ? options.maxConcurrent
      : process.env.GETFACS_MAX_CONCURRENT || DEFAULT_MAX_CONCURRENT_LOOKUPS
  );
  const lookupFn = options.lookupFn || lookupDocument;
  const log = options.logger || defaultLog;

  let activeLookups = 0;

  return async function requestHandler(req, res) {
    const startMs = Date.now();
    const url = new URL(req.url || '/', 'http://localhost');
    const path = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    try {
      if (method === 'GET' && path === '/health') {
        sendJson(res, 200, { status: 'ok', service: 'getfacs' });
        return;
      }

      if (configuredApiKey) {
        const providedKey = extractApiKey(req);
        if (!timingSafeMatch(providedKey, configuredApiKey)) {
          log('warn', {
            event: 'auth_failed',
            method,
            path,
            status_code: 401,
            duration_ms: Date.now() - startMs,
          });
          sendJson(res, 401, {
            status: 'error',
            code: 'unauthorized',
            message: 'API key inválida o faltante.',
          });
          return;
        }
      }

      if (method === 'POST' && path === '/api/v1/documents/parse-xml') {
        const body = await readJsonBody(req);
        if (typeof body.content !== 'string' || !body.content.trim()) {
          sendJson(res, 422, {
            status: 'error',
            code: 'validation_error',
            message: 'El campo content es obligatorio.',
          });
          return;
        }

        try {
          const input = body.is_base64
            ? Buffer.from(body.content, 'base64')
            : body.content;
          const data = parseUblDocument(input);
          log('info', {
            event: 'parse_xml',
            method,
            path,
            status_code: 200,
            duration_ms: Date.now() - startMs,
            document_number: data.document_number,
            type_code: data.type_code,
          });
          sendJson(res, 200, {
            status: 'success',
            strategy_used: 'xml_parser',
            data,
          });
        } catch (err) {
          log('warn', {
            event: 'parse_xml_failed',
            method,
            path,
            status_code: 422,
            duration_ms: Date.now() - startMs,
            error: err.message,
          });
          sendJson(res, 422, {
            status: 'error',
            code: 'invalid_xml',
            message: err.message,
          });
        }
        return;
      }

      if (method === 'POST' && path === '/api/v1/documents/lookup') {
        const body = await readJsonBody(req);
        const validation = validateLookupPayload(body);
        if (!validation.valid) {
          sendJson(res, 422, {
            status: 'error',
            code: 'validation_error',
            message: 'Datos de entrada inválidos.',
            errors: validation.errors,
          });
          return;
        }

        if (activeLookups >= maxConcurrent) {
          log('warn', {
            event: 'lookup_busy',
            method,
            path,
            status_code: 429,
            active_lookups: activeLookups,
            duration_ms: Date.now() - startMs,
          });
          sendJson(res, 429, {
            status: 'error',
            code: 'busy',
            message:
              'Servicio ocupado, demasiadas consultas simultáneas. Intenta nuevamente en unos segundos.',
          });
          return;
        }

        const { credentials, document, strategy } = validation.value;
        activeLookups += 1;

        try {
          const result = await lookupFn({ credentials, document, strategy });
          log('info', {
            event: 'lookup_success',
            method,
            path,
            status_code: 200,
            duration_ms: Date.now() - startMs,
            ...(result.timings_ms ? { timings_ms: result.timings_ms } : {}),
            strategy_requested: strategy,
            strategy_used: result.strategy_used,
            ruc: credentials.ruc,
            supplier_ruc: document.supplier_ruc,
            document_number: `${document.series}-${document.correlative}`,
          });
          sendJson(res, 200, {
            status: 'success',
            strategy_used: result.strategy_used,
            data: result.data,
          });
        } catch (err) {
          const code = err instanceof SunatError ? err.code : 'internal_error';
          const statusCode =
            err instanceof SunatError ? mapSunatErrorToStatus(err.code) : 500;
          log('error', {
            event: 'lookup_error',
            method,
            path,
            status_code: statusCode,
            error_code: code,
            duration_ms: Date.now() - startMs,
            strategy_requested: strategy,
            ruc: credentials.ruc,
            supplier_ruc: document.supplier_ruc,
            document_number: `${document.series}-${document.correlative}`,
            message: err.message,
          });
          sendJson(res, statusCode, {
            status: 'error',
            code,
            message: err.message,
          });
        } finally {
          activeLookups = Math.max(0, activeLookups - 1);
        }
        return;
      }

      sendJson(res, 404, {
        status: 'error',
        code: 'not_found',
        message: 'Ruta no encontrada.',
      });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      const code = err.code || 'internal_error';
      log('error', {
        event: 'request_error',
        method,
        path,
        status_code: statusCode,
        error_code: code,
        duration_ms: Date.now() - startMs,
        message: err.message,
      });
      sendJson(res, statusCode, {
        status: 'error',
        code,
        message: err.message || 'Error interno del servidor.',
      });
    }
  };
}

/**
 * Start the HTTP server on the configured host and port.
 * @param {{ host?: string, port?: number } & Parameters<typeof createApp>[0]} [options]
 */
function startServer(options = {}) {
  const host = options.host || process.env.HOST || '127.0.0.1';
  const port =
    options.port !== undefined ? Number(options.port) : Number(process.env.PORT || 8090);
  const app = createApp(options);
  const server = http.createServer(app);

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve({
        server,
        host,
        port: boundPort,
        url: `http://${host}:${boundPort}`,
        close: () =>
          new Promise((resClose, rejClose) => {
            server.close((err) => (err ? rejClose(err) : resClose()));
          }),
      });
    });
  });
}

if (require.main === module) {
  startServer()
    .then(({ host, port, close }) => {
      defaultLog('info', { event: 'server_started', host, port });

      const shutdown = (signal) => {
        defaultLog('info', { event: 'server_stopping', signal });
        Promise.allSettled([close(), closeSharedBrowser()]).finally(() => {
          process.exit(0);
        });
      };

      process.once('SIGTERM', () => shutdown('SIGTERM'));
      process.once('SIGINT', () => shutdown('SIGINT'));
    })
    .catch((err) => {
      defaultLog('error', { event: 'server_start_failed', message: err.message });
      process.exit(1);
    });
}

module.exports = {
  createApp,
  startServer,
  mapSunatErrorToStatus,
};
