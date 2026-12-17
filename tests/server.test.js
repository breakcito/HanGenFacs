'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { startServer } = require('../src/server');
const { SunatError } = require('../src/sunat/errors');

function buildSingleXmlZip(fileName, xmlText) {
  const nameBuf = Buffer.from(fileName, 'utf8');
  const rawBuf = Buffer.from(xmlText, 'utf8');
  const compressedBuf = zlib.deflateRawSync(rawBuf);

  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(0, 6);
  lfh.writeUInt16LE(8, 8);
  lfh.writeUInt32LE(compressedBuf.length, 18);
  lfh.writeUInt32LE(rawBuf.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);

  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(compressedBuf.length, 20);
  cd.writeUInt32LE(rawBuf.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(0, 42);

  const centralDirOffset = lfh.length + nameBuf.length + compressedBuf.length;
  const centralDirSize = cd.length + nameBuf.length;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(centralDirOffset, 16);

  return Buffer.concat([lfh, nameBuf, compressedBuf, cd, nameBuf, eocd]);
}

const MINIMAL_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns:cac="urn:cac" xmlns:cbc="urn:cbc">
  <cbc:ID>F002-00000999</cbc:ID>
  <cbc:IssueDate>2026-04-12</cbc:IssueDate>
  <cbc:InvoiceTypeCode>01</cbc:InvoiceTypeCode>
  <cbc:DocumentCurrencyCode>PEN</cbc:DocumentCurrencyCode>
  <cac:AccountingSupplierParty>
    <cac:Party>
      <cac:PartyIdentification><cbc:ID schemeID="6">20600123456</cbc:ID></cac:PartyIdentification>
      <cac:PartyLegalEntity><cbc:RegistrationName>EMPRESA TEST S.A.C.</cbc:RegistrationName></cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingSupplierParty>
  <cac:LegalMonetaryTotal>
    <cbc:PayableAmount currencyID="PEN">118.00</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
  <cac:InvoiceLine>
    <cbc:InvoicedQuantity unitCode="NIU">1</cbc:InvoicedQuantity>
    <cbc:LineExtensionAmount currencyID="PEN">100.00</cbc:LineExtensionAmount>
    <cac:Item><cbc:Description>Producto prueba</cbc:Description></cac:Item>
    <cac:Price><cbc:PriceAmount currencyID="PEN">100.00</cbc:PriceAmount></cac:Price>
  </cac:InvoiceLine>
</Invoice>`;

test('GET /health and POST /api/v1/documents/parse-xml (XML + ZIP base64)', async () => {
  const srv = await startServer({ host: '127.0.0.1', port: 0, apiKey: '', logger: () => {} });
  try {
    const healthRes = await fetch(`${srv.url}/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { status: 'ok', service: 'getfacs' });

    const xmlRes = await fetch(`${srv.url}/api/v1/documents/parse-xml`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: MINIMAL_XML }),
    });
    assert.equal(xmlRes.status, 200);
    const xmlJson = await xmlRes.json();
    assert.equal(xmlJson.status, 'success');
    assert.equal(xmlJson.strategy_used, 'xml_parser');
    assert.equal(xmlJson.data.document_number, 'F002-00000999');
    assert.equal(xmlJson.data.items.length, 1);

    const zipBase64 = buildSingleXmlZip('20600123456-01-F002-00000999.xml', MINIMAL_XML).toString(
      'base64'
    );
    const zipRes = await fetch(`${srv.url}/api/v1/documents/parse-xml`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: zipBase64, is_base64: true }),
    });
    assert.equal(zipRes.status, 200);
    const zipJson = await zipRes.json();
    assert.equal(zipJson.status, 'success');
    assert.equal(zipJson.strategy_used, 'xml_parser');
    assert.equal(zipJson.data.supplier.doc_number, '20600123456');
    assert.equal(zipJson.data.total, 118);
  } finally {
    await srv.close();
  }
});

test('API key guard rejects missing/invalid keys with 401 and accepts x-api-key or Bearer', async () => {
  const srv = await startServer({
    host: '127.0.0.1',
    port: 0,
    apiKey: 'super-secret-key',
    logger: () => {},
  });

  try {
    // Health remains accessible.
    const healthRes = await fetch(`${srv.url}/health`);
    assert.equal(healthRes.status, 200);

    // Missing API key -> 401.
    const noKeyRes = await fetch(`${srv.url}/api/v1/documents/parse-xml`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: MINIMAL_XML }),
    });
    assert.equal(noKeyRes.status, 401);

    // Wrong API key -> 401.
    const badKeyRes = await fetch(`${srv.url}/api/v1/documents/parse-xml`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'wrong' },
      body: JSON.stringify({ content: MINIMAL_XML }),
    });
    assert.equal(badKeyRes.status, 401);

    // Valid x-api-key -> 200.
    const goodHeaderRes = await fetch(`${srv.url}/api/v1/documents/parse-xml`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'super-secret-key' },
      body: JSON.stringify({ content: MINIMAL_XML }),
    });
    assert.equal(goodHeaderRes.status, 200);

    // Valid Authorization Bearer -> 200.
    const goodBearerRes = await fetch(`${srv.url}/api/v1/documents/parse-xml`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer super-secret-key',
      },
      body: JSON.stringify({ content: MINIMAL_XML }),
    });
    assert.equal(goodBearerRes.status, 200);
  } finally {
    await srv.close();
  }
});

test('POST /api/v1/documents/lookup validates payload (422), maps SunatErrors, enforces concurrency (429), and never logs sol_pass', async () => {
  const logEntries = [];
  let releaseBlocker;
  const blockerPromise = new Promise((resolve) => {
    releaseBlocker = resolve;
  });

  const mockLookup = async ({ document }) => {
    if (document.correlative === '999') {
      await blockerPromise;
      return { strategy_used: 'cpe_recibidos', data: { document_number: 'F001-999' } };
    }
    if (document.correlative === '423') {
      throw new SunatError('captcha_required', 'CAPTCHA required');
    }
    if (document.correlative === '401') {
      throw new SunatError('invalid_credentials', 'Bad SOL creds');
    }
    if (document.correlative === '404') {
      throw new SunatError('not_found', 'Document missing');
    }
    if (document.correlative === '502') {
      throw new SunatError('sunat_unavailable', 'SUNAT down');
    }
    return { strategy_used: 'gre_wizard', data: { document_number: 'F001-1' } };
  };

  const srv = await startServer({
    host: '127.0.0.1',
    port: 0,
    apiKey: '',
    maxConcurrent: 1,
    lookupFn: mockLookup,
    logger: (level, payload) => logEntries.push({ level, ...payload }),
  });

  try {
    // 422 validation error on invalid RUC & missing fields.
    const invalidRes = await fetch(`${srv.url}/api/v1/documents/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        credentials: { ruc: '123', sol_user: '', sol_pass: '' },
        document: { supplier_ruc: 'abc', type_code: '01', series: 'F001', correlative: '' },
      }),
    });
    assert.equal(invalidRes.status, 422);
    const invalidJson = await invalidRes.json();
    assert.equal(invalidJson.code, 'validation_error');
    assert.ok(invalidJson.errors['credentials.ruc']);
    assert.ok(invalidJson.errors['document.supplier_ruc']);

    const basePayload = (correlative) => ({
      credentials: { ruc: '20123456789', sol_user: 'MODDATOS', sol_pass: 'TOP_SECRET_SOL_PASS' },
      document: {
        supplier_ruc: '20555111222',
        type_code: '01',
        series: 'F001',
        correlative,
      },
    });

    // SunatError status mappings.
    for (const [corr, expectedStatus] of [
      ['423', 423],
      ['401', 401],
      ['404', 404],
      ['502', 502],
    ]) {
      const res = await fetch(`${srv.url}/api/v1/documents/lookup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(basePayload(corr)),
      });
      assert.equal(res.status, expectedStatus);
    }

    // Concurrency limiter (maxConcurrent = 1): second concurrent call gets 429.
    const firstReq = fetch(`${srv.url}/api/v1/documents/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(basePayload('999')),
    });
    await new Promise((r) => setTimeout(r, 30));

    const busyRes = await fetch(`${srv.url}/api/v1/documents/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(basePayload('1')),
    });
    assert.equal(busyRes.status, 429);
    const busyJson = await busyRes.json();
    assert.equal(busyJson.code, 'busy');

    releaseBlocker();
    const firstRes = await firstReq;
    assert.equal(firstRes.status, 200);

    // Ensure sol_pass was never logged anywhere.
    const serializedLogs = JSON.stringify(logEntries);
    assert.equal(serializedLogs.includes('TOP_SECRET_SOL_PASS'), false);
  } finally {
    await srv.close();
  }
});
