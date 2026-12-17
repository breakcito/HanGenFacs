'use strict';

const { SunatError } = require('./errors');
const { launchBrowser, loginSol } = require('./loginSol');
const { strategyGreWizard } = require('./strategyGreWizard');
const { strategyCpeRecibidos } = require('./strategyCpeRecibidos');

const VALID_STRATEGIES = new Set(['auto', 'gre_wizard', 'cpe_recibidos']);

/**
 * Stateless multi-tenant SUNAT document lookup orchestrator.
 * Always isolates browser state per call and closes browser resources in `finally`.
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

  const browserFactory = deps.browserFactory || launchBrowser;
  const loginFn = deps.loginFn || loginSol;
  const greFn = deps.greFn || strategyGreWizard;
  const cpeFn = deps.cpeFn || strategyCpeRecibidos;

  let browser = null;
  let context = null;

  try {
    browser = await browserFactory();
    context = await browser.newContext({
      acceptDownloads: true,
      locale: 'es-PE',
      timezoneId: 'America/Lima',
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      viewport: { width: 1366, height: 768 },
    });

    const page = await context.newPage();
    await loginFn(page, credentials);

    if (strategy === 'gre_wizard') {
      const data = await greFn(page, document);
      return { strategy_used: 'gre_wizard', data };
    }

    if (strategy === 'cpe_recibidos') {
      const data = await cpeFn(page, document);
      return { strategy_used: 'cpe_recibidos', data };
    }

    // Strategy 'auto': try GRE Wizard first, fall back to CPE Recibidos on mismatch/unavailability.
    try {
      const data = await greFn(page, document);
      return { strategy_used: 'gre_wizard', data };
    } catch (err) {
      if (
        err instanceof SunatError &&
        (err.code === 'gre_wizard_unavailable' || err.code === 'not_found')
      ) {
        const data = await cpeFn(page, document);
        return { strategy_used: 'cpe_recibidos', data };
      }
      throw err;
    }
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

module.exports = {
  lookupDocument,
  VALID_STRATEGIES,
};
