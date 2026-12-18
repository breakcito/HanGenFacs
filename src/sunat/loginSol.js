'use strict';

const { chromium } = require('@playwright/test');
const { SunatError } = require('./errors');

const SUNAT_MENU_URL = 'https://e-menu.sunat.gob.pe/cl-ti-itmenu/MenuInternet.htm?pestana=*&agrupacion=*';

function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-9;]*m/g, '');
}

const CAPTCHA_MESSAGE =
  'SUNAT solicitó verificación CAPTCHA. Usa importar XML/ZIP o intenta nuevamente.';

const CAPTCHA_SELECTORS = [
  '.g-recaptcha',
  'iframe[src*="recaptcha"]',
  '.h-captcha',
  'iframe[src*="hcaptcha"]',
  '#txtCaptcha',
  'input[name*="captcha" i]',
  'input[id*="captcha" i]',
  'img[src*="captcha" i]',
];

const INVALID_CREDENTIAL_PATTERNS = [
  /usuario\s*(o|y)\s*clave.*(incorrect|inv[aá]lid)/i,
  /datos\s+ingresados\s+son\s+incorrectos/i,
  /el\s+ruc\s+ingresado\s+no\s+es\s+v[aá]lido/i,
  /no\s+existe\s+el\s+usuario/i,
  /clave\s+sol.*(incorrect|inv[aá]lid)/i,
  /credenciales.*(incorrect|inv[aá]lid)/i,
  /falla\s+en\s+la\s+autenticaci[oó]n/i,
  /incorrectos\s+o\s+no\s+existen/i,
  /usuario\s+bloqueado/i,
];

const SAFE_LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-http2',
  '--disable-blink-features=AutomationControlled',
];

async function launchBrowser() {
  const headless = process.env.GETFACS_HEADLESS !== 'false';
  return chromium.launch({
    headless,
    args: SAFE_LAUNCH_ARGS,
  });
}

async function detectCaptcha(page) {
  const contexts = [page, ...page.frames()];
  for (const ctx of contexts) {
    try {
      const url = typeof ctx.url === 'function' ? ctx.url() : '';
      if (/recaptcha|hcaptcha|\/captcha/i.test(url)) {
        throw new SunatError('captcha_required', CAPTCHA_MESSAGE);
      }

      const hasCaptcha = await ctx.evaluate((selectors) => {
        for (const sel of selectors) {
          const el = document.querySelector(sel);
          if (!el) continue;
          const style = window.getComputedStyle(el);
          const visible =
            style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            (el.offsetParent !== null ||
              style.position === 'fixed' ||
              el.getClientRects().length > 0);
          if (visible || sel.includes('recaptcha') || sel.includes('hcaptcha')) {
            return true;
          }
        }
        return false;
      }, CAPTCHA_SELECTORS);

      if (hasCaptcha) {
        throw new SunatError('captcha_required', CAPTCHA_MESSAGE);
      }
    } catch (err) {
      if (err instanceof SunatError) throw err;
    }
  }
}

async function readLoginError(page) {
  const errorSelectors = [
    '#spanMensajeError',
    '#msgError',
    '.alert-danger',
    '.mensajeError',
    '.error-message',
    '[role="alert"]',
  ];

  const contexts = [page, ...page.frames()];
  for (const ctx of contexts) {
    for (const selector of errorSelectors) {
      try {
        const loc = ctx.locator(selector).first();
        if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
          const text = ((await loc.innerText().catch(() => '')) || '').trim();
          if (text) return text;
        }
      } catch {
        // Frame may have detached during redirect.
      }
    }
  }

  try {
    const currentUrl = page.url() || '';
    const bodyText = await page.locator('body').innerText({ timeout: 1500 });
    if (/oauth2\/error/i.test(currentUrl) && bodyText.trim()) {
      for (const pattern of INVALID_CREDENTIAL_PATTERNS) {
        if (pattern.test(bodyText)) {
          return bodyText.replace(/\s+/g, ' ').trim();
        }
      }
      return bodyText.replace(/\s+/g, ' ').trim();
    }
    for (const pattern of INVALID_CREDENTIAL_PATTERNS) {
      if (pattern.test(bodyText)) {
        const match = bodyText.match(pattern);
        return match ? match[0] : 'Credenciales SOL inválidas.';
      }
    }
  } catch {
    // Ignore transient navigation reads.
  }

  return null;
}

async function hasMenuLoaded(page) {
  const currentUrl = page.url() || '';
  if (/loginMenuSol|AutenticaMenuInternet/i.test(currentUrl) && !/e-menu\.sunat\.gob\.pe\/cl-ti-itmenu\/MenuInternet\.htm/i.test(currentUrl.split('?')[0])) {
    return false;
  }

  const menuSelectors = ['#divMenu', '#txtBusca', 'iframe#ifrVCE', '#divOpcionServicio2'];
  for (const selector of menuSelectors) {
    try {
      const count = await page.locator(selector).count();
      if (count > 0) return true;
    } catch {
      // Ignore transient navigation state.
    }
  }
  return page.frames().some((f) => {
    const name = f.name() || '';
    const pathOnly = (f.url() || '').split('?')[0];
    return name === 'ifrVCE' || /e-menu\.sunat\.gob\.pe\/cl-ti-itmenu\/MenuInternet\.htm/i.test(pathOnly);
  });
}

async function dismissModals(page) {
  const closeSelectors = [
    '.modal.in .close',
    '.modal.show .close',
    '.modal.show button',
    '.modal.in button',
    '#btnCerrar',
    'button.close[data-dismiss="modal"]',
  ];

  const contexts = [page, ...page.frames()];
  for (const ctx of contexts) {
    try {
      await ctx.evaluate((selectors) => {
        for (const sel of selectors) {
          const nodes = document.querySelectorAll(sel);
          for (const el of nodes) {
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') continue;
            const txt = (el.innerText || el.textContent || '').trim();
            if (
              sel.includes('.close') ||
              sel === '#btnCerrar' ||
              /^(cerrar|entendido|aceptar|continuar|×)$/i.test(txt)
            ) {
              el.click();
            }
          }
        }
      }, closeSelectors);
    } catch {
      // Ignore non-interactive or detached modals.
    }
  }
}

async function findLoginContext(page) {
  const contexts = [page, ...page.frames()];
  for (const ctx of contexts) {
    try {
      if ((await ctx.locator('#txtRuc').count()) > 0) {
        return ctx;
      }
      if ((await ctx.locator('#btnPorRuc').count()) > 0) {
        return ctx;
      }
    } catch {
      // Ignore detached frame.
    }
  }
  return page;
}

/**
 * Authenticate into SUNAT Portal SOL without solving or bypassing CAPTCHAs.
 * @param {import('@playwright/test').Page} page
 * @param {{ ruc: string, sol_user: string, sol_pass: string }} credentials
 */
async function loginSol(page, credentials) {
  const timeoutMs = Number(process.env.GETFACS_TIMEOUT_MS || 30000);

  try {
    await page.goto(SUNAT_MENU_URL, {
      waitUntil: 'domcontentloaded',
      timeout: timeoutMs,
    });
  } catch (err) {
    throw new SunatError(
      'sunat_unavailable',
      `No se pudo conectar con SUNAT SOL: ${stripAnsi(err.message)}`
    );
  }

  await page
    .waitForFunction(
      () => {
        if (
          document.querySelector('#divMenu, #txtBusca, iframe#ifrVCE, #divOpcionServicio2')
        ) {
          return true;
        }
        const ruc = document.querySelector('#txtRuc');
        const stateInput = document.querySelector('input[name="state"]');
        return Boolean(ruc && stateInput && stateInput.value && stateInput.value.length > 0);
      },
      { timeout: Math.min(timeoutMs, 15000) }
    )
    .catch(() => {});

  await page.waitForTimeout(150);
  await detectCaptcha(page);

  if (await hasMenuLoaded(page)) {
    await dismissModals(page);
    return;
  }

  const loginCtx = await findLoginContext(page);

  // Switch to RUC tab if SUNAT presents DNI/RUC tabs.
  const rucTabSelectors = ['#btnPorRuc', 'button:has-text("RUC")', 'a:has-text("RUC")'];
  for (const selector of rucTabSelectors) {
    const tab = loginCtx.locator(selector).first();
    if ((await tab.count().catch(() => 0)) > 0 && (await tab.isVisible().catch(() => false))) {
      await tab.click({ timeout: 3000 }).catch(() => {});
      break;
    }
  }

  try {
    await loginCtx.locator('#txtRuc').waitFor({ state: 'visible', timeout: 15000 });
  } catch {
    await detectCaptcha(page);
    throw new SunatError(
      'sunat_unavailable',
      'No se encontró el formulario de acceso SUNAT SOL.'
    );
  }

  await detectCaptcha(page);

  await loginCtx.locator('#txtRuc').fill(String(credentials.ruc));
  await loginCtx.locator('#txtUsuario').fill(String(credentials.sol_user));
  await loginCtx.locator('#txtContrasena').fill(String(credentials.sol_pass));

  await detectCaptcha(page);

  const submitBtn = loginCtx.locator('#btnAceptar').first();
  await submitBtn.click({ timeout: 10000 });

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await detectCaptcha(page);

    if (await hasMenuLoaded(page)) {
      await page.waitForTimeout(150);
      await dismissModals(page);
      return;
    }

    const errMsg = await readLoginError(page);
    if (errMsg) {
      const isCredError =
        INVALID_CREDENTIAL_PATTERNS.some((rx) => rx.test(errMsg)) ||
        /incorrect|inv[aá]lid|clave|usuario|ruc/i.test(errMsg);
      throw new SunatError(
        isCredError ? 'invalid_credentials' : 'sunat_unavailable',
        errMsg
      );
    }

    await page.waitForTimeout(200);
  }

  await detectCaptcha(page);
  throw new SunatError(
    'sunat_unavailable',
    'Tiempo de espera agotado al iniciar sesión en SUNAT SOL.'
  );
}

/**
 * Ensure the SOL menu is visible (returning to MenuInternet if needed while preserving cookies).
 * @param {import('@playwright/test').Page} page
 */
async function ensureSolMenu(page) {
  if (await hasMenuLoaded(page)) {
    await dismissModals(page);
    return;
  }

  const timeoutMs = Number(process.env.GETFACS_TIMEOUT_MS || 30000);
  await page.goto(SUNAT_MENU_URL, {
    waitUntil: 'domcontentloaded',
    timeout: timeoutMs,
  });
  await page.waitForTimeout(800);
  await detectCaptcha(page);
  if (!(await hasMenuLoaded(page))) {
    throw new SunatError(
      'sunat_unavailable',
      'No se pudo cargar el menú principal de SUNAT SOL.'
    );
  }
  await dismissModals(page);
}

/**
 * Open a SUNAT SOL menu leaf directly by its DOM element ID (works even when parent nodes are collapsed).
 * @param {import('@playwright/test').Page} page
 * @param {string[]} menuIds
 */
async function clickMenuById(page, menuIds) {
  await ensureSolMenu(page);

  for (const id of menuIds) {
    const selector = id.startsWith('#') ? id : `#${id}`;
    const contexts = [page, ...page.frames()];
    for (const ctx of contexts) {
      try {
        const clicked = await ctx.evaluate((sel) => {
          const el = document.querySelector(sel);
          if (!el) return false;
          el.click();
          return true;
        }, selector);
        if (clicked) {
          await page.waitForTimeout(200);
          await dismissModals(page);
          await detectCaptcha(page);
          return true;
        }
      } catch (err) {
        if (err instanceof SunatError) throw err;
      }
    }
  }
  return false;
}

/**
 * Click through a SUNAT SOL menu hierarchy across main page or menu frames.
 * @param {import('@playwright/test').Page} page
 * @param {string[]} steps
 */
async function clickMenuPath(page, steps) {
  await ensureSolMenu(page);

  for (const label of steps) {
    let clicked = false;
    const contexts = [page, ...page.frames()];

    for (const ctx of contexts) {
      const candidates = [
        ctx.locator('#divMenu, #divOpcionServicio2, nav, .menu').getByText(label, { exact: true }).first(),
        ctx.getByText(label, { exact: true }).first(),
        ctx.locator(`a:has-text("${label}"), span:has-text("${label}"), li:has-text("${label}")`).first(),
      ];

      for (const loc of candidates) {
        try {
          if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
            await loc.click({ timeout: 5000 });
            clicked = true;
            break;
          }
        } catch {
          // Try next selector/context.
        }
      }
      if (clicked) break;
    }

    if (!clicked) {
      // Fallback: use SOL menu quick-search input (#txtBusca) for the leaf step.
      const searchInput = page.locator('#txtBusca').first();
      if (
        label === steps[steps.length - 1] &&
        (await searchInput.count().catch(() => 0)) > 0 &&
        (await searchInput.isVisible().catch(() => false))
      ) {
        await searchInput.fill(label);
        await page.waitForTimeout(500);
        const resultItem = page.getByText(label, { exact: false }).first();
        if ((await resultItem.count().catch(() => 0)) > 0) {
          await resultItem.click({ timeout: 5000 });
          clicked = true;
        }
      }
    }

    if (!clicked) {
      return false;
    }

    await page.waitForTimeout(500);
    await dismissModals(page);
    await detectCaptcha(page);
  }

  return true;
}

/**
 * Return all frames ordered with likely application frames first.
 * @param {import('@playwright/test').Page} page
 */
function getCandidateFrames(page) {
  const frames = page.frames();
  const prioritized = [];
  const rest = [];

  for (const frame of frames) {
    const name = frame.name() || '';
    const url = frame.url() || '';
    if (
      /iframeApplication|ifrVCE/i.test(name) ||
      /gre|cpe|factura|consulta|see-sol|itmenu/i.test(url)
    ) {
      prioritized.push(frame);
    } else {
      rest.push(frame);
    }
  }

  return [...prioritized, ...rest, page];
}

module.exports = {
  SUNAT_MENU_URL,
  SunatError,
  launchBrowser,
  loginSol,
  detectCaptcha,
  dismissModals,
  ensureSolMenu,
  clickMenuById,
  clickMenuPath,
  getCandidateFrames,
};
