'use strict';

const fs = require('node:fs/promises');
const { parseUblDocument } = require('../ublParser');
const { SunatError } = require('./errors');
const {
  clickMenuById,
  clickMenuPath,
  detectCaptcha,
  dismissModals,
  getCandidateFrames,
} = require('./loginSol');

const CPE_GEM_MENU_ID = 'nivel4_11_9_5_1_1';
const CPE_SOL_MENU_ID = 'nivel4_11_5_3_1_2';

const CPE_MENU_PATHS = [
  ['Empresas', 'Comprobantes de Pago', 'SEE - Del Contribuyente', 'Consultas de Comprobantes', 'Consultar Factura, Boletas y Notas'],
  ['Empresas', 'Comprobantes de Pago', 'SEE - SOL', 'Factura Electrónica', 'Consultar Factura y Nota'],
  ['Empresas', 'Comprobantes de Pago', 'SEE - SOL', 'Consultar Factura y Nota'],
];

function formatSunatDate(date) {
  const dd = String(date.getDate()).padStart(2, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const yyyy = String(date.getFullYear());
  return `${dd}/${mm}/${yyyy}`;
}

function buildDateRange(issueDate) {
  const now = new Date();
  if (issueDate && /^\d{4}-\d{2}-\d{2}$/.test(issueDate)) {
    const [y, m, d] = issueDate.split('-').map(Number);
    const target = new Date(y, m - 1, d);
    const from = new Date(target.getTime() - 86400000);
    const toCandidate = new Date(target.getTime() + 86400000);
    const to = toCandidate > now ? now : toCandidate;
    return {
      from: formatSunatDate(from),
      to: formatSunatDate(to),
    };
  }
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 86400000);
  return {
    from: formatSunatDate(thirtyDaysAgo),
    to: formatSunatDate(now),
  };
}

async function openConsultaScreen(page, doc) {
  const isSeeSolSeries = /^E/i.test(String(doc?.series || '').trim());
  const orderedIds = isSeeSolSeries
    ? [CPE_SOL_MENU_ID, CPE_GEM_MENU_ID]
    : [CPE_GEM_MENU_ID, CPE_SOL_MENU_ID];

  if (await clickMenuById(page, orderedIds)) {
    await page.waitForTimeout(250);
    await dismissModals(page);
    await detectCaptcha(page);
    return true;
  }

  for (const path of CPE_MENU_PATHS) {
    const ok = await clickMenuPath(page, path);
    if (ok) {
      await page.waitForTimeout(250);
      await dismissModals(page);
      await detectCaptcha(page);
      return true;
    }
  }
  return false;
}

async function waitForDojoReady(page, ctx, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const waitUnderlay = await ctx.locator('#waitMessage_underlay').isVisible().catch(() => false);
    const hasCriterio =
      (await ctx.locator('[id="criterio.ruc"], input[name="rucEmisor"], input[name*="serie" i]').first().isVisible().catch(() => false));
    if (!waitUnderlay && hasCriterio) {
      return true;
    }
    await detectCaptcha(page);
    await page.waitForTimeout(200);
  }
  return false;
}

async function findConsultaFrame(page, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const ctx of getCandidateFrames(page)) {
      try {
        const url = typeof ctx.url === 'function' ? ctx.url() : '';
        const isConsultaUrl = /conscpegem|conscpemype|consultar\.do/i.test(url);
        const hasRecibidos =
          (await ctx.locator('text=/Tipo de Consulta|Recibid/i').count().catch(() => 0)) > 0;
        const hasInputs =
          (await ctx.locator('input, select').count().catch(() => 0)) > 1;
        if ((isConsultaUrl || hasRecibidos) && hasInputs) {
          return ctx;
        }
      } catch {
        // Ignore detached frame.
      }
    }
    await detectCaptcha(page);
    await page.waitForTimeout(200);
  }
  return null;
}

async function selectRecibidosOption(ctx, page, typeCode) {
  const gemLabelMap = {
    '01': 'FE Recibidas',
    '07': 'NC Recibidas',
    '08': 'ND Recibidas',
  };
  const targetMenuLabel = gemLabelMap[typeCode] || 'FE Recibidas';

  const arrow = ctx.locator('#widget_criterio\\.tipoConsulta .dijitArrowButtonInner, .dijitDownArrowButton').first();
  if ((await arrow.count().catch(() => 0)) > 0 && (await arrow.isVisible().catch(() => false))) {
    await arrow.click({ timeout: 4000 }).catch(() => {});
    await page.waitForTimeout(150);
    const menuItem = ctx.locator(`.dijitMenuItem:has-text("${targetMenuLabel}")`).first();
    if ((await menuItem.count().catch(() => 0)) > 0) {
      await menuItem.click({ timeout: 4000 }).catch(() => {});
      await page.waitForTimeout(200);
      return true;
    }
    const fallbackItem = ctx.locator('.dijitMenuItem:has-text("Recibid")').first();
    if ((await fallbackItem.count().catch(() => 0)) > 0) {
      await fallbackItem.click({ timeout: 4000 }).catch(() => {});
      await page.waitForTimeout(200);
      return true;
    }
  }

  const radioOrLabel = ctx
    .locator(
      'label:has-text("Recibid"), input[type="radio"][value*="R" i], a:has-text("Recibid"), span:has-text("Comprobantes Recibidos")'
    )
    .first();
  if ((await radioOrLabel.count().catch(() => 0)) > 0) {
    await radioOrLabel.click({ timeout: 4000 }).catch(() => {});
  }

  const selects = ctx.locator('select');
  const selectCount = await selects.count().catch(() => 0);
  for (let i = 0; i < selectCount; i += 1) {
    const select = selects.nth(i);
    const options = await select.locator('option').allInnerTexts().catch(() => []);
    const matched = options.find((opt) => /recibid/i.test(opt));
    if (matched) {
      await select.selectOption({ label: matched.trim() }).catch(() => {});
      return true;
    }
  }
  return false;
}

async function fillFirstVisible(ctx, selectors, value) {
  if (!value) return false;
  for (const sel of selectors) {
    const loc = ctx.locator(sel).first();
    if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) {
      await loc.fill(String(value));
      return true;
    }
  }
  return false;
}

async function selectDocumentTypeIfPresent(ctx, typeCode) {
  const labelMap = {
    '01': /factura/i,
    '03': /boleta/i,
    '07': /cr[eé]dito/i,
    '08': /d[eé]bito/i,
  };
  const rx = labelMap[typeCode];
  if (!rx) return;

  const selects = ctx.locator('select');
  const count = await selects.count().catch(() => 0);
  for (let i = 0; i < count; i += 1) {
    const select = selects.nth(i);
    const options = await select.locator('option').allInnerTexts().catch(() => []);
    const match = options.find((opt) => rx.test(opt) && !/recibid|emitid/i.test(opt));
    if (match) {
      await select.selectOption({ label: match.trim() }).catch(() => {});
      break;
    }
  }
}

function buildDocMatchRegex(series, correlative) {
  const escapedSeries = String(series).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const num = String(Number.parseInt(correlative, 10));
  const escapedCorr = String(correlative).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (num !== 'NaN') {
    return new RegExp(`${escapedSeries}\\s*[-–]?\\s*0*${num}\\b`, 'i');
  }
  return new RegExp(`${escapedSeries}\\s*[-–]?\\s*${escapedCorr}\\b`, 'i');
}

async function readDownloadIntoMemory(download) {
  const tempPath = await download.path().catch(() => null);
  try {
    if (tempPath) {
      return await fs.readFile(tempPath);
    }
    const stream = await download.createReadStream();
    if (!stream) {
      throw new Error('Playwright download stream unavailable');
    }
    const chunks = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  } finally {
    if (tempPath) {
      await fs.unlink(tempPath).catch(() => {});
    }
  }
}

function repairLatin1Mojibake(text) {
  const raw = String(text || '');
  if (!/[ÃÂ][^\x00-\x7f]|Ã±|Ã¡|Ã©|Ã­|Ã³|Ãº|Ã‘|Â/.test(raw)) {
    return raw;
  }
  try {
    const decoded = Buffer.from(raw, 'latin1').toString('utf8');
    if (decoded && !decoded.includes('\ufffd')) {
      return decoded.replace(/\u00a0/g, ' ');
    }
  } catch {
    // Keep original if conversion fails.
  }
  return raw;
}

function parseNumeric(value, fallback = 0) {
  if (value === null || value === undefined) return fallback;
  const cleaned = String(value).replace(/S\/|\$|PEN|USD|,/gi, '').trim();
  const n = Number.parseFloat(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

function parseGemTextareaResponse(html) {
  const match = String(html || '').match(/<textarea[^>]*>([\s\S]*?)<\/textarea>/i);
  if (!match) return null;
  try {
    const outer = JSON.parse(match[1].trim());
    const rows = typeof outer.data === 'string' ? JSON.parse(outer.data) : outer.data;
    return {
      codeError: outer.codeError,
      rows: Array.isArray(rows) ? rows : [],
    };
  } catch {
    return null;
  }
}

async function parseGemPopupDocument(popup, doc, gridMeta) {
  await popup.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
  await popup.waitForTimeout(250);

  const extracted = await popup.evaluate(() => {
    const bodyText = document.body.innerText || '';
    const tables = Array.from(document.querySelectorAll('table'));
    let itemRows = [];
    // Find the innermost table whose header contains Cant. and Descripción.
    for (let i = tables.length - 1; i >= 0; i -= 1) {
      const table = tables[i];
      if (table.querySelector('table')) continue;
      const trs = Array.from(table.querySelectorAll('tr'));
      const headerIdx = trs.findIndex(
        (tr) => /Cant\./i.test(tr.innerText) && /Descripci[oó]n/i.test(tr.innerText)
      );
      if (headerIdx >= 0) {
        itemRows = trs.slice(headerIdx + 1).map((tr) =>
          Array.from(tr.querySelectorAll('td')).map((td) => (td.innerText || '').trim())
        );
        break;
      }
    }
    return { bodyText, itemRows };
  });

  const cleanBody = repairLatin1Mojibake(extracted.bodyText);
  const items = [];
  for (const cols of extracted.itemRows) {
    if (cols.length < 7) continue;
    const qtyCell = cols[0].replace(/,/g, '').trim();
    if (!/^\d+(?:\.\d+)?$/.test(qtyCell)) continue;
    const quantity = parseNumeric(qtyCell, 0);
    const rawDesc = repairLatin1Mojibake(cols[3] || '').replace(/\s+/g, ' ').trim();
    const rawCode = (cols[2] || '').trim();
    const rawUm = (cols[1] || '').trim().toUpperCase();
    const unitCode = rawUm === 'UNIDAD' ? 'NIU' : rawUm || 'NIU';
    const unitValue = parseNumeric(cols[4], 0);
    const total = parseNumeric(cols[6], quantity * unitValue);

    if (!rawDesc || quantity <= 0) continue;
    items.push({
      internal_code: rawCode && rawCode !== '-' ? rawCode : null,
      description: rawDesc,
      unit_code: unitCode,
      quantity,
      unit_value: unitValue,
      total,
    });
  }

  const meta = gridMeta || {};
  const issueDateMatch = cleanBody.match(/FECHA DE EMISI[OÓ]N\s*:\s*(\d{4}-\d{2}-\d{2})/i);
  const supplierNameMatch = cleanBody.match(/RAZ[OÓ]N SOCIAL\s*:\s*([^\n]+)/i);
  const currencyMatch = cleanBody.match(/MONEDA\s*:\s*([^\n]+)/i);
  const totalMatch = cleanBody.match(/Importe Total\s*S\/\s*([\d,]+(?:\.\d+)?)/i);

  const metaDateRaw = String(meta.fechaEmisionDesc || '').trim();
  const metaDate = /^\d{2}\/\d{2}\/\d{4}$/.test(metaDateRaw)
    ? metaDateRaw.split('/').reverse().join('-')
    : metaDateRaw;

  const supplierDesc = repairLatin1Mojibake(meta.nroRucEmisorDesc || '');
  const metaSupplierName = supplierDesc.includes(' - ')
    ? supplierDesc.split(' - ').slice(1).join(' - ').trim()
    : '';

  const series = String(meta.nroSerie || doc.series).trim();
  const correlative = String(meta.nroFactura || doc.correlative).trim();
  const itemsSum = items.reduce((acc, it) => acc + it.total, 0);

  return {
    type_code: String(meta.codCpe || doc.type_code),
    series,
    correlative,
    document_number: `${series}-${correlative}`,
    issue_date: (issueDateMatch && issueDateMatch[1]) || metaDate || doc.issue_date || '',
    currency:
      meta.codigoMoneda ||
      (/d[oó]lar|usd/i.test(currencyMatch ? currencyMatch[1] : '') ? 'USD' : 'PEN'),
    total:
      parseNumeric(meta.importeTotalDesc, 0) ||
      (totalMatch ? parseNumeric(totalMatch[1], itemsSum) : itemsSum),
    supplier: {
      doc_type: '6',
      doc_number: String(meta.nroRucEmisor || doc.supplier_ruc).trim(),
      name:
        metaSupplierName ||
        (supplierNameMatch ? supplierNameMatch[1].trim() : ''),
    },
    items,
  };
}

/**
 * Lookup an invoice via SUNAT SEE-Del Contribuyente / SEE-SOL -> Comprobantes Recibidos.
 * Reuses the active authenticated SOL session on `page`.
 * @param {import('@playwright/test').Page} page
 * @param {{ supplier_ruc: string, type_code: string, series: string, correlative: string, issue_date?: string }} doc
 * @param {Record<string, number> | null} [timingsOut]
 */
async function strategyCpeRecibidos(page, doc, timingsOut = null) {
  const recordTiming = (key, startMs) => {
    if (timingsOut && typeof timingsOut === 'object') {
      timingsOut[key] = Date.now() - startMs;
    }
  };

  const openStart = Date.now();
  const opened = await openConsultaScreen(page, doc);
  recordTiming('open_ms', openStart);
  if (!opened) {
    throw new SunatError(
      'sunat_unavailable',
      'No se pudo acceder a Consultar Factura y Nota en SUNAT SOL.'
    );
  }

  const frameStart = Date.now();
  const ctx = await findConsultaFrame(page);
  recordTiming('frame_ms', frameStart);
  if (!ctx) {
    throw new SunatError(
      'sunat_unavailable',
      'El formulario de consulta de comprobantes SUNAT no cargó correctamente.'
    );
  }

  const dojoStart = Date.now();
  await waitForDojoReady(page, ctx);
  recordTiming('dojo_ms', dojoStart);

  const formStart = Date.now();
  await selectRecibidosOption(ctx, page, doc.type_code);
  await selectDocumentTypeIfPresent(ctx, doc.type_code);

  if (doc.issue_date) {
    const { from, to } = buildDateRange(doc.issue_date);
    await fillFirstVisible(
      ctx,
      [
        '[id="criterio.fecDesde"]',
        'input[name="fecDesde"]',
        'input[name*="fechaInicio" i]',
        'input[id*="fecIni" i]',
        'input[id*="desde" i]',
      ],
      from
    );
    await fillFirstVisible(
      ctx,
      [
        '[id="criterio.fecHasta"]',
        'input[name="fecHasta"]',
        'input[name*="fechaFin" i]',
        'input[id*="fecFin" i]',
        'input[id*="hasta" i]',
      ],
      to
    );
  }

  await fillFirstVisible(
    ctx,
    ['[id="criterio.ruc"]', 'input[name="rucEmisor"]', 'input[name*="ruc" i]', 'input[id*="ruc" i]'],
    doc.supplier_ruc
  );
  await fillFirstVisible(
    ctx,
    ['[id="criterio.serie"]', 'input[name="serie"]', 'input[id*="serie" i]'],
    doc.series
  );
  await fillFirstVisible(
    ctx,
    [
      '[id="criterio.numero"]',
      'input[name="numero"]',
      'input[id*="numero" i]',
      'input[name*="correlativo" i]',
      'input[id*="correlativo" i]',
    ],
    doc.correlative
  );
  recordTiming('form_ms', formStart);

  let gemGridPayload = null;
  const onResponse = async (res) => {
    try {
      const url = res.url() || '';
      if (/conscpegem\/consultar\.do$/i.test(url) && res.request().method() === 'POST') {
        const text = await res.text().catch(() => '');
        const parsed = parseGemTextareaResponse(text);
        if (parsed) {
          gemGridPayload = parsed;
        }
      }
    } catch {
      // Ignore closed streams.
    }
  };

  page.on('response', onResponse);

  try {
    const searchStart = Date.now();
    const searchBtnSelectors = [
      '[id="criterio.btnContinuar"]',
      'button:has-text("Buscar")',
      'button:has-text("Consultar")',
      'input[type="submit"]',
      'button[type="submit"]',
      '#btnBuscar',
      '#btnConsultar',
    ];

    let searched = false;
    for (const sel of searchBtnSelectors) {
      const btn = ctx.locator(sel).first();
      if ((await btn.count().catch(() => 0)) > 0 && (await btn.isVisible().catch(() => false))) {
        await btn.click({ timeout: 5000 });
        searched = true;
        break;
      }
    }

    if (!searched) {
      throw new SunatError(
        'sunat_unavailable',
        'No se encontró el botón Consultar en Comprobantes Recibidos.'
      );
    }

    const searchDeadline = Date.now() + 12000;
    while (Date.now() < searchDeadline) {
      await detectCaptcha(page);
      const hasViewLink =
        (await ctx.locator('a[onclick*="consultaFactura.view"]').count().catch(() => 0)) > 0;
      const hasTableRows =
        (await ctx.locator('table tbody tr, .dojoxGridRow').count().catch(() => 0)) > 0 &&
        !(await ctx.locator('#waitMessage_underlay').isVisible().catch(() => false));
      if (hasViewLink || (gemGridPayload && gemGridPayload.rows.length === 0) || hasTableRows) {
        if (hasViewLink || (gemGridPayload && gemGridPayload.rows.length === 0)) break;
      }
      await page.waitForTimeout(200);
    }
    recordTiming('search_ms', searchStart);

    if (gemGridPayload && gemGridPayload.rows.length === 0) {
      throw new SunatError(
        'not_found',
        `No se encontró el comprobante ${doc.series}-${doc.correlative} del emisor ${doc.supplier_ruc} en SUNAT.`
      );
    }

    // Path A (ol-ti-itconscpegem): open "Visualizar" popup (consultaFactura.view)
    const viewLinks = ctx.locator('a[onclick*="consultaFactura.view"]');
    if ((await viewLinks.count().catch(() => 0)) > 0) {
      const gridRows = (gemGridPayload && gemGridPayload.rows) || [];
      const docRegex = buildDocMatchRegex(doc.series, doc.correlative);
      let matchedIdx = gridRows.findIndex(
        (r) =>
          (!doc.supplier_ruc || String(r.nroRucEmisor || '').trim() === String(doc.supplier_ruc)) &&
          docRegex.test(`${r.nroSerie || ''}-${r.nroFactura || ''}`)
      );
      if (matchedIdx < 0) matchedIdx = 0;

      const targetLink =
        ctx.locator(`a[onclick*="consultaFactura.view('${matchedIdx}')"]`).first();
      const clickLoc = (await targetLink.count().catch(() => 0)) > 0 ? targetLink : viewLinks.first();

      const popupStart = Date.now();
      const browserCtx = page.context();
      const [popup] = await Promise.all([
        browserCtx.waitForEvent('page', { timeout: 10000 }),
        clickLoc.click({ timeout: 5000 }),
      ]);
      try {
        const res = await parseGemPopupDocument(popup, doc, gridRows[matchedIdx]);
        recordTiming('popup_ms', popupStart);
        return res;
      } finally {
        await popup.close().catch(() => {});
      }
    }

    // Path B (SEE-SOL or downloadable XML row)
    const rows = ctx.locator('table tbody tr, .dojoxGridRow');
    const rowCount = await rows.count().catch(() => 0);
    const docRegex = buildDocMatchRegex(doc.series, doc.correlative);

    let targetRow = null;
    for (let i = 0; i < rowCount; i += 1) {
      const row = rows.nth(i);
      const text = ((await row.innerText().catch(() => '')) || '').trim();
      if (!text) continue;
      const matchesDoc = docRegex.test(text);
      const matchesRuc = !doc.supplier_ruc || text.includes(doc.supplier_ruc) || rowCount === 1;
      if (matchesDoc && matchesRuc) {
        targetRow = row;
        break;
      }
    }

    if (!targetRow) {
      throw new SunatError(
        'not_found',
        `No se encontró el comprobante ${doc.series}-${doc.correlative} del emisor ${doc.supplier_ruc} en Comprobantes Recibidos.`
      );
    }

    const xmlTriggerSelectors = [
      'a:has-text("XML")',
      'button:has-text("XML")',
      '[title*="XML" i]',
      'img[alt*="XML" i]',
      'a[onclick*="xml" i]',
      'button[onclick*="xml" i]',
    ];

    let xmlTrigger = null;
    for (const sel of xmlTriggerSelectors) {
      const loc = targetRow.locator(sel).first();
      if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) {
        xmlTrigger = loc;
        break;
      }
    }

    if (!xmlTrigger) {
      throw new SunatError(
        'not_found',
        `El comprobante ${doc.series}-${doc.correlative} no tiene opción de descarga XML disponible.`
      );
    }

    const downloadStart = Date.now();
    const timeoutMs = Number(process.env.GETFACS_TIMEOUT_MS || 20000);
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: timeoutMs }),
      xmlTrigger.click({ timeout: 5000 }),
    ]);

    const rawBytes = await readDownloadIntoMemory(download);
    const parsed = parseUblDocument(rawBytes);
    recordTiming('download_ms', downloadStart);
    return parsed;
  } finally {
    page.off('response', onResponse);
  }
}

module.exports = {
  strategyCpeRecibidos,
  buildDateRange,
  buildDocMatchRegex,
};
