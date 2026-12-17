'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { parseUblXml, parseUblDocument, extractXmlFromZip } = require('../src/ublParser');

function buildMinimalZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content, store = false } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const compressedBuf = store ? rawBuf : zlib.deflateRawSync(rawBuf);
    const method = store ? 0 : 8;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0, 6); // flags
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(0, 14); // crc32 (unused by inflateRawSync)
    lfh.writeUInt32LE(compressedBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compressedBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(compressedBuf.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);

    centralParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + compressedBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

const SAMPLE_INVOICE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"
         xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
         xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cbc:ID>F001-00001234</cbc:ID>
  <cbc:IssueDate>2026-04-10</cbc:IssueDate>
  <cbc:InvoiceTypeCode listID="0101">01</cbc:InvoiceTypeCode>
  <cbc:DocumentCurrencyCode>PEN</cbc:DocumentCurrencyCode>
  <cac:Signature>
    <cbc:ID>SignSUNAT</cbc:ID>
  </cac:Signature>
  <cac:AccountingSupplierParty>
    <cac:Party>
      <cac:PartyIdentification>
        <cbc:ID schemeID="6">20555111222</cbc:ID>
      </cac:PartyIdentification>
      <cac:PartyName>
        <cbc:Name>ACME NOMBRE COMERCIAL</cbc:Name>
      </cac:PartyName>
      <cac:PartyLegalEntity>
        <cbc:RegistrationName><![CDATA[ACME PERÚ & ASOCIADOS S.A.C.]]></cbc:RegistrationName>
      </cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingSupplierParty>
  <cac:LegalMonetaryTotal>
    <cbc:PayableAmount currencyID="PEN">354.00</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
  <cac:InvoiceLine>
    <cbc:ID>1</cbc:ID>
    <cbc:InvoicedQuantity unitCode="NIU">2.00</cbc:InvoicedQuantity>
    <cbc:LineExtensionAmount currencyID="PEN">200.00</cbc:LineExtensionAmount>
    <cac:Item>
      <cbc:Description>Tornillo &amp; Tuerca &quot;M8&quot; &lt;Acero&gt;</cbc:Description>
      <cbc:Description>Presentaci&#xF3;n en caja x 100 &#241;</cbc:Description>
      <cac:SellersItemIdentification>
        <cbc:ID>SKU-001</cbc:ID>
      </cac:SellersItemIdentification>
    </cac:Item>
    <cac:Price>
      <cbc:PriceAmount currencyID="PEN">100.00</cbc:PriceAmount>
    </cac:Price>
  </cac:InvoiceLine>
  <cac:InvoiceLine>
    <cbc:ID>2</cbc:ID>
    <cbc:InvoicedQuantity unitCode="ZZ">1</cbc:InvoicedQuantity>
    <cbc:LineExtensionAmount currencyID="PEN">100.00</cbc:LineExtensionAmount>
    <cac:Item>
      <cbc:Description><![CDATA[Servicio de calibración & ajuste 'pro']]></cbc:Description>
    </cac:Item>
    <cac:Price>
      <cbc:PriceAmount currencyID="PEN">100.00</cbc:PriceAmount>
    </cac:Price>
  </cac:InvoiceLine>
</Invoice>`;

test('parses UBL 2.1 Invoice with multiple lines, CDATA, XML entities, and joined descriptions', () => {
  const parsed = parseUblXml(SAMPLE_INVOICE_XML);

  assert.equal(parsed.type_code, '01');
  assert.equal(parsed.document_number, 'F001-00001234');
  assert.equal(parsed.series, 'F001');
  assert.equal(parsed.correlative, '00001234');
  assert.equal(parsed.issue_date, '2026-04-10');
  assert.equal(parsed.currency, 'PEN');
  assert.equal(parsed.total, 354);
  assert.deepEqual(parsed.supplier, {
    doc_type: '6',
    doc_number: '20555111222',
    name: 'ACME PERÚ & ASOCIADOS S.A.C.',
  });
  assert.equal(parsed.items.length, 2);
  assert.deepEqual(parsed.items[0], {
    internal_code: 'SKU-001',
    description: 'Tornillo & Tuerca "M8" <Acero> Presentación en caja x 100 ñ',
    unit_code: 'NIU',
    quantity: 2,
    unit_value: 100,
    total: 200,
  });
  assert.deepEqual(parsed.items[1], {
    internal_code: null,
    description: "Servicio de calibración & ajuste 'pro'",
    unit_code: 'ZZ',
    quantity: 1,
    unit_value: 100,
    total: 100,
  });
});

test('parses UBL 2.1 CreditNote with RequestedMonetaryTotal and CreditedQuantity', () => {
  const creditNoteXml = `<?xml version="1.0" encoding="UTF-8"?>
  <CreditNote xmlns:cac="urn:cac" xmlns:cbc="urn:cbc">
    <cbc:ID>FC01-00000045</cbc:ID>
    <cbc:IssueDate>2026-04-11</cbc:IssueDate>
    <cbc:DocumentCurrencyCode>USD</cbc:DocumentCurrencyCode>
    <cac:AccountingSupplierParty>
      <cac:Party>
        <cac:PartyIdentification><cbc:ID>20111222333</cbc:ID></cac:PartyIdentification>
        <cac:PartyName><cbc:Name>PROVEEDOR S.A.</cbc:Name></cac:PartyName>
      </cac:Party>
    </cac:AccountingSupplierParty>
    <cac:RequestedMonetaryTotal>
      <cbc:PayableAmount currencyID="USD">118.00</cbc:PayableAmount>
    </cac:RequestedMonetaryTotal>
    <cac:CreditNoteLine>
      <cbc:ID>1</cbc:ID>
      <cbc:CreditedQuantity unitCode="KGM">5</cbc:CreditedQuantity>
      <cbc:LineExtensionAmount currencyID="USD">100.00</cbc:LineExtensionAmount>
      <cac:Item>
        <cbc:Description>Devolución parcial &apos;lote A&apos;</cbc:Description>
        <cac:SellersItemIdentification><cbc:ID>MAT-9</cbc:ID></cac:SellersItemIdentification>
      </cac:Item>
      <cac:Price><cbc:PriceAmount currencyID="USD">20.00</cbc:PriceAmount></cac:Price>
    </cac:CreditNoteLine>
  </CreditNote>`;

  const parsed = parseUblXml(creditNoteXml);
  assert.equal(parsed.type_code, '07');
  assert.equal(parsed.document_number, 'FC01-00000045');
  assert.equal(parsed.series, 'FC01');
  assert.equal(parsed.correlative, '00000045');
  assert.equal(parsed.currency, 'USD');
  assert.equal(parsed.total, 118);
  assert.equal(parsed.supplier.doc_type, '6');
  assert.equal(parsed.supplier.name, 'PROVEEDOR S.A.');
  assert.deepEqual(parsed.items, [
    {
      internal_code: 'MAT-9',
      description: "Devolución parcial 'lote A'",
      unit_code: 'KGM',
      quantity: 5,
      unit_value: 20,
      total: 100,
    },
  ]);
});

test('extracts and parses UBL XML from compressed ZIP buffer (preferring non-CDR XML)', () => {
  const cdrXml = '<ApplicationResponse><cbc:ID>R-1</cbc:ID></ApplicationResponse>';
  const zipBuffer = buildMinimalZip([
    { name: 'R-20555111222-01-F001-00001234.xml', content: cdrXml },
    { name: '20555111222-01-F001-00001234.xml', content: SAMPLE_INVOICE_XML },
  ]);

  const extracted = extractXmlFromZip(zipBuffer);
  assert.ok(extracted.includes('F001-00001234'));

  const parsed = parseUblDocument(zipBuffer);
  assert.equal(parsed.document_number, 'F001-00001234');
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.total, 354);
});
