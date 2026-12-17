'use strict';

const { SunatError } = require('./errors');
const {
  clickMenuById,
  clickMenuPath,
  detectCaptcha,
  dismissModals,
  getCandidateFrames,
} = require('./loginSol');

const GRE_MENU_IDS = ['nivel4_62_1_1_1_1'];
const GRE_MENU_PATHS = [
  ['Empresas', 'Guía de Remisión Electrónica', 'Emisión de GRE', 'Emisión de GRE'],
  ['Empresas', 'Guía de Remisión Electrónica', 'Emisión de GRE', 'Guía de Remisión Remitente'],
];

function toFloat(value, fallback = 0) {
  if (value === null || value === undefined) return fallback;
  const num = Number.parseFloat(String(value).replace(/,/g, '').trim());
  return Number.isFinite(num) ? num : fallback;
}

function pickFirst(obj, keys, fallback = '') {
  if (!obj || typeof obj !== 'object') return fallback;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && String(obj[key]).trim() !== '') {
      return obj[key];
    }
  }
  return fallback;
}

function findNestedDocumentPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;

  const directKeys = [
    'detalleComprobanteBean',
    'listaItems',
    'items',
    'detalles',
    'detalle',
    'bienes',
    'listaBienes',
    'comprobante',
    'documento',
    'data',
    'resultado',
  ];

  const hasItems = (obj) =>
    Array.isArray(obj.detalleComprobanteBean) ||
    Array.isArray(obj.listaItems) ||
    Array.isArray(obj.items) ||
    Array.isArray(obj.detalles) ||
    Array.isArray(obj.detalle) ||
    Array.isArray(obj.bienes) ||
    Array.isArray(obj.listaBienes);

  const hasDocMeta = (obj) =>
    Boolean(
      pickFirst(obj, [
        'desRazonSocialEmisor',
        'razonSocialEmisor',
        'razonSocial',
        'nombreEmisor',
        'numRucEmisor',
        'rucEmisor',
        'numeroRuc',
        'mtoImpTotal',
        'importeTotal',
        'total',
      ])
    );

  if (hasItems(payload) || hasDocMeta(payload)) {
    return payload;
  }

  for (const key of directKeys) {
    const nested = payload[key];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const found = findNestedDocumentPayload(nested);
      if (found) return found;
    }
  }

  return null;
}

function normalizeGreItems(rawItems) {
  if (!Array.isArray(rawItems)) return [];
  return rawItems
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const rawCode = String(
        pickFirst(item, [
          'codigoItem',
          'codBien',
          'codigo',
          'codigoProducto',
          'internal_code',
          'codProducto',
        ], '')
      ).trim();
      const internalCode = rawCode === '-' ? '' : rawCode;
      const description = String(
        pickFirst(item, [
          'descripcion',
          'desBien',
          'desItem',
          'description',
          'glosa',
        ], '')
      )
        .replace(/\s+/g, ' ')
        .trim();
      const unitCode =
        String(
          pickFirst(item, ['codigoUnidadMedida', 'codUnidadMedida', 'unidadMedida', 'unitCode', 'unit_code'], 'NIU')
        ).trim() || 'NIU';
      const quantity = toFloat(
        pickFirst(item, ['cantidad', 'cntBien', 'quantity', 'cntItem'], 0),
        0
      );
      const unitValue = toFloat(
        pickFirst(
          item,
          ['mtoValorUnitario', 'valorUnitario', 'precioUnitario', 'unit_value'],
          0
        ),
        0
      );
      const total = toFloat(
        pickFirst(
          item,
          ['mtoValorVenta', 'valorVenta', 'mtoImpTotal', 'total', 'importe'],
          quantity * unitValue
        ),
        0
      );

      if (!description && !internalCode && quantity === 0) return null;

      return {
        internal_code: internalCode || null,
        description,
        unit_code: unitCode,
        quantity,
        unit_value: unitValue,
        total,
      };
    })
    .filter(Boolean);
}

/**
 * Normalize a SUNAT GRE JSON payload into the standard document shape.
 * @param {object} rawPayload
 * @param {{ supplier_ruc: string, type_code: string, series: string, correlative: string, issue_date?: string }} doc
 */
function normalizeGrePayload(rawPayload, doc) {
  const source = findNestedDocumentPayload(rawPayload) || rawPayload;
  const rawItems =
    source.detalleComprobanteBean ||
    source.listaItems ||
    source.items ||
    source.detalles ||
    source.detalle ||
    source.bienes ||
    source.listaBienes ||
    [];

  const items = normalizeGreItems(rawItems);
  const series = String(
    pickFirst(source, ['serieComprobante', 'numSerie', 'serie', 'series'], doc.series)
  ).trim();
  const correlative = String(
    pickFirst(
      source,
      ['numeroComprobante', 'numDocumento', 'numero', 'correlativo', 'correlative'],
      doc.correlative
    )
  ).trim();
  const typeCode = String(
    pickFirst(
      source,
      ['tipoComprobante', 'codTipoDocumento', 'tipoDocumento', 'type_code'],
      doc.type_code
    )
  ).trim();

  const issueDateRaw = String(
    pickFirst(source, ['fechaEmision', 'fecEmision', 'issue_date'], doc.issue_date || '')
  ).trim();
  const issueDate = /^\d{2}\/\d{2}\/\d{4}$/.test(issueDateRaw)
    ? issueDateRaw.split('/').reverse().join('-')
    : issueDateRaw;

  const currency =
    String(
      pickFirst(source, ['codMoneda', 'moneda', 'currency'], 'PEN')
    ).trim() || 'PEN';

  const itemsSum = items.reduce((acc, it) => acc + (Number.isFinite(it.total) ? it.total : 0), 0);
  const total = toFloat(
    pickFirst(source, ['mtoImpTotal', 'importeTotal', 'total', 'montoTotal'], itemsSum),
    itemsSum
  );

  const supplierDocNumber = String(
    pickFirst(
      source,
      ['numeroRuc', 'numRucEmisor', 'rucEmisor', 'numDocEmisor', 'ruc'],
      doc.supplier_ruc
    )
  ).trim();
  const supplierName = String(
    pickFirst(
      source,
      ['desRazonSocialEmisor', 'razonSocialEmisor', 'razonSocial', 'nombreEmisor'],
      ''
    )
  ).trim();

  return {
    type_code: typeCode,
    series,
    correlative,
    document_number: series ? `${series}-${correlative}` : correlative,
    issue_date: issueDate,
    currency,
    total,
    supplier: {
      doc_type: '6',
      doc_number: supplierDocNumber,
      name: supplierName,
    },
    items,
  };
}

async function openGreWizard(page) {
  if (await clickMenuById(page, GRE_MENU_IDS)) {
    await page.waitForTimeout(250);
    await dismissModals(page);
    await detectCaptcha(page);
    return true;
  }

  for (const path of GRE_MENU_PATHS) {
    const navigated = await clickMenuPath(page, path);
    if (navigated) {
      await page.waitForTimeout(400);
      await dismissModals(page);
      await detectCaptcha(page);
      return true;
    }
  }
  return false;
}

function extractJwtFromUrl(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const tok = parsed.searchParams.get('token');
    if (tok && tok.includes('.')) return tok;
  } catch {
    // Ignore malformed URLs.
  }
  return null;
}

async function fetchGreInvoiceDirect(page, jwt, doc) {
  const corrNum = Number.parseInt(String(doc.correlative), 10);
  const corrSegment = Number.isFinite(corrNum) ? String(corrNum) : String(doc.correlative).trim();
  const endpoint = `https://api-cpe.sunat.gob.pe/v1/contribuyente/gre/cpegem/comprobante/${encodeURIComponent(
    String(doc.supplier_ruc).trim()
  )}-${encodeURIComponent(String(doc.type_code).trim())}-${encodeURIComponent(
    String(doc.series).trim().toUpperCase()
  )}-${encodeURIComponent(corrSegment)}`;

  const res = await page.request.get(endpoint, {
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/json, text/plain, */*',
    },
    timeout: 10000,
  });

  const status = res.status();
  if (status === 404 || status === 422) {
    const errJson = await res.json().catch(() => null);
    throw new SunatError(
      'not_found',
      (errJson && (errJson.msg || errJson.message || errJson.mensaje)) ||
        `No se encontró el comprobante ${doc.series}-${doc.correlative} del emisor ${doc.supplier_ruc} en GRE.`
    );
  }

  if (status !== 200) {
    return null;
  }

  const json = await res.json().catch(() => null);
  if (!json || typeof json !== 'object') {
    return null;
  }

  const serialized = JSON.stringify(json);
  if (/no\s+existe|no\s+se\s+encontr|no\s+pertenece|no\s+v[aá]lido/i.test(serialized)) {
    throw new SunatError(
      'not_found',
      json.msg || json.message || json.mensaje || 'Comprobante no encontrado en GRE.'
    );
  }

  const candidate = findNestedDocumentPayload(json);
  if (!candidate) {
    return null;
  }

  const normalized = normalizeGrePayload(candidate, doc);
  if (normalized.items.length > 0 || normalized.supplier.name) {
    return normalized;
  }
  return null;
}

async function waitForGreFrame(page, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const ctx of getCandidateFrames(page)) {
      try {
        const url = typeof ctx.url === 'function' ? ctx.url() : '';
        if (/emitirgre/i.test(url)) {
          const hasRemitente = (await ctx.locator('button:has-text("Remitente")').count().catch(() => 0)) > 0;
          if (hasRemitente) return ctx;
        }
      } catch {
        // Frame may still be loading.
      }
    }
    await detectCaptcha(page);
    await page.waitForTimeout(400);
  }
  return null;
}

async function navigateGreToRelatedDocsModal(page, frame, doc) {
  // Step 1: Datos de emisión -> Remitente -> Comercio exterior: No -> Motivo: Compra -> Siguiente
  await frame.locator('button:has-text("Remitente")').first().click({ timeout: 8000 });
  const rdNo = frame.locator('#rdNo').first();
  await rdNo.waitFor({ state: 'visible', timeout: 5000 });
  await rdNo.click();

  const motivoSelect = frame.locator('#motivoTraslado .ng-select-container').first();
  await motivoSelect.click({ timeout: 5000 });
  await frame.locator('.ng-option:has-text("Compra")').first().click({ timeout: 5000 });
  await frame.locator('button:has-text("Siguiente")').first().click({ timeout: 5000 });

  // Step 2: Actores -> Agregar Proveedor (supplier RUC) -> Siguiente
  await frame.locator('text=/Agrega un Proveedor/i').waitFor({ state: 'visible', timeout: 8000 });
  await frame.locator('button:has-text("Agregar")').first().click({ timeout: 5000 });

  const provRuc = frame.locator('#nroDocumento').first();
  await provRuc.waitFor({ state: 'visible', timeout: 5000 });
  await provRuc.fill(String(doc.supplier_ruc));
  await provRuc.press('Tab').catch(() => {});

  // Wait for RUC lookup to populate disabled razonSocial before clicking Agregar
  const razonInput = frame.locator('input[formcontrolname="razonSocial"]').first();
  const lookupDeadline = Date.now() + 6000;
  while (Date.now() < lookupDeadline) {
    const val = ((await razonInput.inputValue().catch(() => '')) || '').trim();
    if (val.length >= 2) break;
    await page.waitForTimeout(250);
  }

  await frame.locator('button:has-text("Agregar")').last().click({ timeout: 5000 });
  await page.waitForTimeout(500);
  await frame.locator('button:has-text("Siguiente")').first().click({ timeout: 5000 });

  // Step 3: Documentos Relacionados -> dismiss info modal -> click Agregar
  await page.waitForTimeout(700);
  const entendidoBtn = frame.locator('button:has-text("Entendido")').first();
  if ((await entendidoBtn.count().catch(() => 0)) > 0 && (await entendidoBtn.isVisible().catch(() => false))) {
    await entendidoBtn.click({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(300);
  }

  await frame.locator('button:has-text("Agregar")').first().click({ timeout: 5000 });
  const tipoSelect = frame.locator('#tipoDocumento .ng-select-container').first();
  await tipoSelect.waitFor({ state: 'visible', timeout: 5000 });
  await tipoSelect.click();

  const optionLabel =
    doc.type_code === '03'
      ? 'Boleta de Venta'
      : doc.type_code === '04'
        ? 'Liquidación de Compra'
        : 'Factura';
  await frame.locator(`.ng-option:has-text("${optionLabel}")`).first().click({ timeout: 5000 });

  const rucEmisorInput = frame.locator('#rucEmisorTwo').first();
  if ((await rucEmisorInput.count().catch(() => 0)) > 0) {
    const currentRuc = ((await rucEmisorInput.inputValue().catch(() => '')) || '').trim();
    if (currentRuc !== String(doc.supplier_ruc)) {
      await rucEmisorInput.fill(String(doc.supplier_ruc));
    }
  }

  const serieInput = frame.locator('#serieDocumento').first();
  const nroInput = frame.locator('#nroDocumento').first();
  await serieInput.waitFor({ state: 'visible', timeout: 5000 });
  await serieInput.fill(String(doc.series));
  await nroInput.fill(String(doc.correlative));
}

async function locateRelatedDocsControls(page) {
  const triggerSelectors = [
    'button:has-text("Documentos Relacionados")',
    'a:has-text("Documentos Relacionados")',
    'span:has-text("Documentos Relacionados")',
    'button:has-text("Agregar Documento")',
    'button:has-text("Doc. Relacionado")',
    'button:has-text("Agregar")',
  ];

  const rucSelectors = [
    'input[name*="ruc" i]',
    'input[id*="ruc" i]',
    'input[placeholder*="RUC" i]',
  ];
  const serieSelectors = [
    'input[name*="serie" i]',
    'input[id*="serie" i]',
    'input[placeholder*="Serie" i]',
  ];
  const numberSelectors = [
    'input[name*="numero" i]',
    'input[id*="numero" i]',
    'input[name*="correlativo" i]',
    'input[id*="correlativo" i]',
    'input[placeholder*="Número" i]',
  ];
  const typeSelectors = [
    'select[name*="tipo" i]',
    'select[id*="tipo" i]',
    'select[id*="codTipo" i]',
  ];

  const findFirstVisible = async (ctx, selectors) => {
    for (const sel of selectors) {
      const loc = ctx.locator(sel).first();
      if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) {
        return loc;
      }
    }
    return null;
  };

  for (const ctx of getCandidateFrames(page)) {
    for (const sel of triggerSelectors) {
      const btn = ctx.locator(sel).first();
      if ((await btn.count().catch(() => 0)) > 0 && (await btn.isVisible().catch(() => false))) {
        await btn.click({ timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(600);
      }
    }

    const rucInput = await findFirstVisible(ctx, rucSelectors);
    const serieInput = await findFirstVisible(ctx, serieSelectors);
    const numberInput = await findFirstVisible(ctx, numberSelectors);
    if (rucInput && serieInput && numberInput) {
      const typeSelect = await findFirstVisible(ctx, typeSelectors);
      return { ctx, rucInput, serieInput, numberInput, typeSelect };
    }
  }

  return null;
}

async function parseGreDomFallback(ctx, doc) {
  const errorLoc = ctx.locator('.alert-danger, .text-danger, .mensajeError, [role="alert"]').first();
  if ((await errorLoc.count().catch(() => 0)) > 0 && (await errorLoc.isVisible().catch(() => false))) {
    const errText = ((await errorLoc.innerText().catch(() => '')) || '').trim();
    if (/no\s+existe|no\s+se\s+encontr|no\s+registrado|inv[aá]lid/i.test(errText)) {
      throw new SunatError('not_found', errText);
    }
  }

  const rows = ctx.locator('table tbody tr');
  const rowCount = await rows.count().catch(() => 0);
  if (rowCount === 0) return null;

  const items = [];
  for (let i = 0; i < rowCount; i += 1) {
    const cells = await rows.nth(i).locator('td').allInnerTexts().catch(() => []);
    const cleaned = cells.map((c) => c.trim()).filter(Boolean);
    if (cleaned.length < 2) continue;

    // Heuristic extraction from GRE table columns: [code?, description, unit?, qty?, value?, total?]
    const numericValues = cleaned
      .map((c) => Number.parseFloat(c.replace(/,/g, '')))
      .filter((n) => Number.isFinite(n));

    const description = cleaned.find((c) => /[a-zA-Z]{3,}/.test(c) && c.length > 3) || cleaned[0];
    const quantity = numericValues.length > 0 ? numericValues[0] : 1;
    const total = numericValues.length > 1 ? numericValues[numericValues.length - 1] : 0;
    const unitValue = quantity > 0 && total > 0 ? Number((total / quantity).toFixed(6)) : 0;

    items.push({
      internal_code: null,
      description,
      unit_code: 'NIU',
      quantity,
      unit_value: unitValue,
      total,
    });
  }

  if (items.length === 0) return null;

  const supplierText = await ctx
    .locator('[id*="razon" i], [name*="razon" i], [id*="emisor" i]')
    .first()
    .inputValue()
    .catch(async () => {
      const el = ctx.locator('[id*="razon" i], [id*="emisor" i]').first();
      return ((await el.innerText().catch(() => '')) || '').trim();
    });

  const totalSum = items.reduce((acc, item) => acc + item.total, 0);

  return {
    type_code: doc.type_code,
    series: doc.series,
    correlative: doc.correlative,
    document_number: `${doc.series}-${doc.correlative}`,
    issue_date: doc.issue_date || '',
    currency: 'PEN',
    total: Number(totalSum.toFixed(6)),
    supplier: {
      doc_type: '6',
      doc_number: doc.supplier_ruc,
      name: (supplierText || '').trim(),
    },
    items,
  };
}

/**
 * Lookup an invoice via SUNAT GRE Wizard ("Documentos Relacionados").
 * @param {import('@playwright/test').Page} page
 * @param {{ supplier_ruc: string, type_code: string, series: string, correlative: string, issue_date?: string }} doc
 */
async function strategyGreWizard(page, doc) {
  if (!['01', '03', '04'].includes(String(doc.type_code))) {
    throw new SunatError(
      'gre_wizard_unavailable',
      `El asistente GRE no consulta comprobantes tipo ${doc.type_code}.`
    );
  }

  let capturedJwt = null;
  const onRequestJwt = (req) => {
    try {
      const url = req.url() || '';
      if (!capturedJwt && /emitirgre\.html/i.test(url)) {
        const tok = extractJwtFromUrl(url);
        if (tok) capturedJwt = tok;
      }
      if (!capturedJwt && /api-cpe\.sunat\.gob\.pe/i.test(url)) {
        const auth = req.headers()['authorization'] || req.headers()['Authorization'] || '';
        if (/^Bearer\s+/i.test(auth)) {
          capturedJwt = auth.replace(/^Bearer\s+/i, '').trim();
        }
      }
    } catch {
      // Ignore request inspection errors.
    }
  };
  page.on('request', onRequestJwt);

  const opened = await openGreWizard(page).catch((err) => {
    page.off('request', onRequestJwt);
    throw err;
  });
  if (!opened) {
    page.off('request', onRequestJwt);
    throw new SunatError(
      'gre_wizard_unavailable',
      'No se encontró la opción de Guía de Remisión Electrónica en el menú SOL.'
    );
  }

  // Fast path: capture GRE session JWT and query api-cpe directly without stepping through UI modals.
  try {
    const jwtDeadline = Date.now() + 6000;
    while (Date.now() < jwtDeadline && !capturedJwt) {
      for (const f of page.frames()) {
        const tok = extractJwtFromUrl(f.url() || '');
        if (tok) {
          capturedJwt = tok;
          break;
        }
      }
      if (capturedJwt) break;
      await detectCaptcha(page);
      await page.waitForTimeout(150);
    }

    if (capturedJwt) {
      const directResult = await fetchGreInvoiceDirect(page, capturedJwt, doc);
      if (directResult) {
        return directResult;
      }
    }
  } catch (err) {
    if (err instanceof SunatError && err.code === 'not_found') {
      throw err;
    }
    if (err instanceof SunatError && err.code === 'captcha_required') {
      throw err;
    }
    // Otherwise fall through to UI wizard navigation cleanly.
  } finally {
    page.off('request', onRequestJwt);
  }

  const greFrame = await waitForGreFrame(page);
  if (!greFrame) {
    throw new SunatError(
      'gre_wizard_unavailable',
      'El asistente Emisión de GRE no cargó dentro del portal SOL.'
    );
  }

  let capturedPayload = null;
  let notFoundMessage = null;

  const onResponse = async (response) => {
    try {
      const url = response.url() || '';
      if (!/api-cpe\.sunat\.gob\.pe.*\/comprobante\//i.test(url)) {
        const contentType = (response.headers()['content-type'] || '').toLowerCase();
        if (!contentType.includes('json')) return;
      }

      if (response.status() === 404 || response.status() === 422) {
        const errJson = await response.json().catch(() => null);
        notFoundMessage =
          (errJson && (errJson.msg || errJson.message || errJson.mensaje)) ||
          `Comprobante ${doc.series}-${doc.correlative} no encontrado en GRE.`;
        return;
      }

      const json = await response.json().catch(() => null);
      if (!json || typeof json !== 'object') return;

      const serialized = JSON.stringify(json);
      if (/no\s+existe|no\s+se\s+encontr|no\s+pertenece|no\s+v[aá]lido/i.test(serialized)) {
        notFoundMessage =
          json.msg || json.message || json.mensaje || 'Comprobante no encontrado en GRE.';
        return;
      }

      const candidate = findNestedDocumentPayload(json);
      if (candidate) {
        capturedPayload = candidate;
      }
    } catch {
      // Ignore non-JSON or closed response streams.
    }
  };

  page.on('response', onResponse);

  try {
    let controls = null;
    const isRealGreSpa =
      /emitirgre/i.test(greFrame.url() || '') &&
      (await greFrame.locator('button:has-text("Remitente")').count().catch(() => 0)) > 0;

    if (isRealGreSpa) {
      await navigateGreToRelatedDocsModal(page, greFrame, doc);
      await greFrame.locator('button:has-text("Agregar")').last().click({ timeout: 5000 });
    } else {
      controls = await locateRelatedDocsControls(page);
      if (!controls) {
        throw new SunatError(
          'gre_wizard_unavailable',
          'La sección Documentos Relacionados de GRE no está disponible.'
        );
      }

      const { ctx, rucInput, serieInput, numberInput, typeSelect } = controls;
      if (typeSelect) {
        await typeSelect.selectOption(String(doc.type_code)).catch(async () => {
          const label = doc.type_code === '03' ? 'Boleta' : 'Factura';
          await typeSelect.selectOption({ label }).catch(() => {});
        });
      }

      await rucInput.fill(String(doc.supplier_ruc));
      await serieInput.fill(String(doc.series));
      await numberInput.fill(String(doc.correlative));

      const searchBtn = ctx.locator('button:has-text("Buscar"), button:has-text("Agregar"), button[type="submit"]').first();
      await searchBtn.click({ timeout: 5000 });
    }

    const waitDeadline = Date.now() + 10000;
    while (Date.now() < waitDeadline && !capturedPayload && !notFoundMessage) {
      await detectCaptcha(page);
      const modalErr = await greFrame
        .locator('text=/no\\s+existe|no\\s+se\\s+encontr|no\\s+cumple|inv[aá]lid/i')
        .first()
        .innerText()
        .catch(() => '');
      if (modalErr && /no\s+existe|no\s+se\s+encontr|no\s+cumple/i.test(modalErr)) {
        notFoundMessage = modalErr.trim();
        break;
      }
      await page.waitForTimeout(300);
    }

    if (notFoundMessage) {
      throw new SunatError('not_found', notFoundMessage);
    }

    if (capturedPayload) {
      const normalized = normalizeGrePayload(capturedPayload, doc);
      if (normalized.items.length > 0 || normalized.supplier.name) {
        return normalized;
      }
    }

    const fallbackCtx = controls ? controls.ctx : greFrame;
    const domParsed = await parseGreDomFallback(fallbackCtx, doc);
    if (domParsed) {
      return domParsed;
    }

    throw new SunatError(
      'not_found',
      `No se obtuvo detalle del comprobante ${doc.series}-${doc.correlative} mediante GRE.`
    );
  } finally {
    page.off('response', onResponse);
  }
}

module.exports = {
  strategyGreWizard,
  normalizeGrePayload,
};
