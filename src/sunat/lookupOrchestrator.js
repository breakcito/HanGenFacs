'use strict';

const crypto = require('node:crypto');
const { SunatError } = require('./errors');
const { launchBrowser, loginSol } = require('./loginSol');
const { strategyGreWizard } = require('./strategyGreWizard');
const { strategyCpeRecibidos } = require('./strategyCpeRecibidos');

const VALID_STRATEGIES = new Set(['auto', 'gre_wizard', 'cpe_recibidos']);
const BLOCKED_RESOURCE_TYPES = new Set(['image', 'font', 'media']);
const MAX_SESSION_CACHE_ENTRIES = 50;

let sharedBrowser = null;
let sharedBrowserPromise = null;
const sessionCache = new Map();

async function getSharedBrowser() {
  if (sharedBrowser && sharedBrowser.isConnected()) {
    return sharedBrowser;
  }
  if (!sharedBrowserPromise) {
    sharedBrowserPromise = launchBrowser()
      .then((browser) => {
        sharedBrowser = browser;
        browser.once('disconnected', () => {
          if (sharedBrowser === browser) {
            sharedBrowser = null;
          }
          sharedBrowserPromise = null;
        });
        return browser;
      })
      .catch((err) => {
        sharedBrowserPromise = null;
        throw err;
      });
  }
  return sharedBrowserPromise;
}

async function closeSharedBrowser() {
  const browser = sharedBrowser;
  sharedBrowser = null;
  sharedBrowserPromise = null;
  if (browser) {
    await browser.close().catch(() => {});
  }
}

function getSessionCacheKey(credentials) {
  return crypto
    .createHash('sha256')
    .update(`${credentials.ruc}\0${credentials.sol_user}\0${credentials.sol_pass}`)
    .digest('hex');
}

function getCachedStorageState(key) {
  const entry = sessionCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    sessionCache.delete(key);
    return null;
  }
  return entry.storageState;
}

function setCachedStorageState(key, storageState) {
  const ttlMs = Number(process.env.GETFACS_SESSION_TTL_MS || 10 * 60 * 1000);
  if (ttlMs <= 0 || !storageState) return;
  if (sessionCache.has(key)) {
    sessionCache.delete(key);
  }
  sessionCache.set(key, {
    storageState,
    expiresAt: Date.now() + ttlMs,
  });
  while (sessionCache.size > MAX_SESSION_CACHE_ENTRIES) {
    const oldestKey = sessionCache.keys().next().value;
    if (oldestKey === undefined) break;
    sessionCache.delete(oldestKey);
  }
}

/**
 * Multi-tenant SUNAT document lookup orchestrator.
 * Isolates browser state per call via fresh incognito-like browser contexts.
 *
 * @param {{
 *   credentials: { ruc: string, sol_user: string, sol_pass: string },
 *   document: { supplier_ruc: string, type_code: string, series: string, correlative: string, issue_date?: string },
 *   strategy?: 'auto' | 'gre_wizard' | 'cpe_recibidos'
 * }} params
 * @param {{
 *   browserFactory?: () => Promise<import('@playwright/test').Browser>,
 *   loginFn?: typeof loginSol,
 *   greFn?: typeof strategyGreWizard,
 *   cpeFn?: typeof strategyCpeRecibidos,
 * }} [deps]
 */
async function lookupDocument(
  { credentials, document, strategy = 'auto' },
  deps = {}
) {
  if (!VALID_STRATEGIES.has(strategy)) {
    throw new Error(`Invalid strategy: ${strategy}`);
  }

  const isCustomBrowser = Boolean(deps.browserFactory);
  const useSessionCache = !deps.browserFactory && !deps.loginFn;
  const browserFactory = deps.browserFactory || getSharedBrowser;
  const loginFn = deps.loginFn || loginSol;
  const greFn = deps.greFn || strategyGreWizard;
  const cpeFn = deps.cpeFn || strategyCpeRecibidos;

  let browser = null;
  let context = null;

  try {
    const contextStart = Date.now();
    browser = await browserFactory();

    const sessionKey = useSessionCache ? getSessionCacheKey(credentials) : null;
    const cachedState = sessionKey ? getCachedStorageState(sessionKey) : null;
    const sessionReused = Boolean(cachedState);

    context = await browser.newContext({
      acceptDownloads: true,
      locale: 'es-PE',
      timezoneId: 'America/Lima',
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      viewport: { width: 1366, height: 768 },
      ...(cachedState ? { storageState: cachedState } : {}),
    });

    if (typeof context.route === 'function') {
      await context.route('**/*', (route) => {
        const req = route.request();
        const type = req.resourceType();
        const url = req.url();
        if (
          BLOCKED_RESOURCE_TYPES.has(type) &&
          !/captcha|recaptcha|hcaptcha/i.test(url)
        ) {
          return route.abort().catch(() => {});
        }
        return route.continue().catch(() => {});
      });
    }

    const page = await context.newPage();
    const contextMs = Date.now() - contextStart;

    const loginStart = Date.now();
    try {
      await loginFn(page, credentials);
    } catch (err) {
      if (sessionKey && err instanceof SunatError && err.code === 'invalid_credentials') {
        sessionCache.delete(sessionKey);
      }
      throw err;
    }

    if (sessionKey && typeof context.storageState === 'function') {
      const state = await context.storageState().catch(() => null);
      if (state) {
        setCachedStorageState(sessionKey, state);
      }
    }
    const loginMs = Date.now() - loginStart;

    const strategyStart = Date.now();
    let cpeMs;
    let greMs;

    if (strategy === 'gre_wizard') {
      const greStart = Date.now();
      const data = await greFn(page, document);
      greMs = Date.now() - greStart;
      return {
        strategy_used: 'gre_wizard',
        data,
        timings_ms: {
          context_ms: contextMs,
          login_ms: loginMs,
          strategy_ms: Date.now() - strategyStart,
          gre_ms: greMs,
          session_reused: sessionReused,
        },
      };
    }

    if (strategy === 'cpe_recibidos') {
      const cpeSteps = {};
      const cpeStart = Date.now();
      const data = await cpeFn(page, document, cpeSteps);
      cpeMs = Date.now() - cpeStart;
      return {
        strategy_used: 'cpe_recibidos',
        data,
        timings_ms: {
          context_ms: contextMs,
          login_ms: loginMs,
          strategy_ms: Date.now() - strategyStart,
          cpe_ms: cpeMs,
          ...(Object.keys(cpeSteps).length > 0 ? { cpe_steps_ms: cpeSteps } : {}),
          session_reused: sessionReused,
        },
      };
    }

    // Strategy 'auto': try CPE Recibidos first, fall back to GRE Wizard on not_found.
    const cpeSteps = {};
    const cpeStart = Date.now();
    try {
      const data = await cpeFn(page, document, cpeSteps);
      cpeMs = Date.now() - cpeStart;
      return {
        strategy_used: 'cpe_recibidos',
        data,
        timings_ms: {
          context_ms: contextMs,
          login_ms: loginMs,
          strategy_ms: Date.now() - strategyStart,
          cpe_ms: cpeMs,
          ...(Object.keys(cpeSteps).length > 0 ? { cpe_steps_ms: cpeSteps } : {}),
          session_reused: sessionReused,
        },
      };
    } catch (err) {
      cpeMs = Date.now() - cpeStart;
      if (err instanceof SunatError && err.code === 'not_found') {
        const greStart = Date.now();
        const data = await greFn(page, document);
        greMs = Date.now() - greStart;
        return {
          strategy_used: 'gre_wizard',
          data,
          timings_ms: {
            context_ms: contextMs,
            login_ms: loginMs,
            strategy_ms: Date.now() - strategyStart,
            cpe_ms: cpeMs,
            ...(Object.keys(cpeSteps).length > 0 ? { cpe_steps_ms: cpeSteps } : {}),
            gre_ms: greMs,
            session_reused: sessionReused,
          },
        };
      }
      throw err;
    }
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    if (isCustomBrowser && browser) {
      await browser.close().catch(() => {});
    }
  }
}

module.exports = {
  lookupDocument,
  closeSharedBrowser,
  VALID_STRATEGIES,
};
