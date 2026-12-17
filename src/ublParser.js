'use strict';

const zlib = require('node:zlib');

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

const SUPPORTED_ROOT_TAGS = new Set(['Invoice', 'CreditNote', 'DebitNote']);

/**
 * Decode standard XML named and numeric entities in a single pass.
 * @param {string} str
 * @returns {string}
 */
function decodeXmlEntities(str) {
  if (!str) return '';
  return str.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (match, entity) => {
    if (NAMED_ENTITIES[entity]) {
      return NAMED_ENTITIES[entity];
    }
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

function stripPrefix(name) {
  const idx = name.indexOf(':');
  return idx >= 0 ? name.slice(idx + 1) : name;
}

function parseAttributes(attrText) {
  const attrs = {};
  if (!attrText) return attrs;
  const regex = /([a-zA-Z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = regex.exec(attrText)) !== null) {
    const rawName = match[1];
    const value = decodeXmlEntities(match[2] !== undefined ? match[2] : match[3]);
    attrs[rawName] = value;
    const local = stripPrefix(rawName);
    if (attrs[local] === undefined) {
      attrs[local] = value;
    }
  }
  return attrs;
}

function findTagEnd(xml, start) {
  let quote = null;
  for (let i = start; i < xml.length; i += 1) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

/**
 * Lightweight pure-JS XML tree parser preserving namespace-stripped local names and CDATA text.
 * @param {string} xmlInput
 */
function parseXmlTree(xmlInput) {
  const xml = String(xmlInput || '').replace(/^\uFEFF/, '');
  const stack = [];
  let root = null;
  let pos = 0;

  while (pos < xml.length) {
    const lt = xml.indexOf('<', pos);
    if (lt === -1) {
      const trailing = xml.slice(pos);
      if (stack.length > 0 && trailing) {
        stack[stack.length - 1].textParts.push(decodeXmlEntities(trailing));
      }
      break;
    }

    if (lt > pos && stack.length > 0) {
      stack[stack.length - 1].textParts.push(decodeXmlEntities(xml.slice(pos, lt)));
    }

    if (xml.startsWith('<![CDATA[', lt)) {
      const endCdata = xml.indexOf(']]>', lt + 9);
      if (endCdata === -1) {
        throw new Error('Malformed XML: unterminated CDATA section');
      }
      if (stack.length > 0) {
        stack[stack.length - 1].textParts.push(xml.slice(lt + 9, endCdata));
      }
      pos = endCdata + 3;
      continue;
    }

    if (xml.startsWith('<!--', lt)) {
      const endComment = xml.indexOf('-->', lt + 4);
      if (endComment === -1) {
        throw new Error('Malformed XML: unterminated comment');
      }
      pos = endComment + 3;
      continue;
    }

    if (xml.startsWith('<?', lt)) {
      const endPi = xml.indexOf('?>', lt + 2);
      if (endPi === -1) {
        throw new Error('Malformed XML: unterminated processing instruction');
      }
      pos = endPi + 2;
      continue;
    }

    if (xml.startsWith('<!', lt)) {
      const endDecl = xml.indexOf('>', lt + 2);
      if (endDecl === -1) {
        throw new Error('Malformed XML: unterminated declaration');
      }
      pos = endDecl + 1;
      continue;
    }

    const gt = findTagEnd(xml, lt + 1);
    if (gt === -1) {
      throw new Error('Malformed XML: unclosed tag');
    }

    const inner = xml.slice(lt + 1, gt).trim();
    pos = gt + 1;

    if (!inner) continue;

    if (inner.startsWith('/')) {
      const closeName = inner.slice(1).trim();
      const closeLocal = stripPrefix(closeName);
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].name === closeName || stack[i].localName === closeLocal) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const selfClosing = inner.endsWith('/');
    const content = selfClosing ? inner.slice(0, -1).trim() : inner;
    const spaceMatch = /\s/.exec(content);
    const tagName = spaceMatch ? content.slice(0, spaceMatch.index) : content;
    const attrText = spaceMatch ? content.slice(spaceMatch.index + 1) : '';

    const node = {
      name: tagName,
      localName: stripPrefix(tagName),
      attrs: parseAttributes(attrText),
      children: [],
      textParts: [],
    };

    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else if (!root) {
      root = node;
    }

    if (!selfClosing) {
      stack.push(node);
    }
  }

  return root;
}

function getText(node) {
  if (!node) return '';
  return node.textParts.join('');
}

function findChild(node, localName) {
  if (!node || !node.children) return null;
  const target = stripPrefix(localName);
  return node.children.find((child) => child.localName === target) || null;
}

function findChildren(node, localName) {
  if (!node || !node.children) return [];
  const target = stripPrefix(localName);
  return node.children.filter((child) => child.localName === target);
}

function findPath(node, ...path) {
  let current = node;
  for (const segment of path) {
    current = findChild(current, segment);
    if (!current) return null;
  }
  return current;
}

function toFloat(value, fallback = 0) {
  if (value === null || value === undefined) return fallback;
  const trimmed = String(value).trim();
  if (!trimmed) return fallback;
  const num = Number.parseFloat(trimmed);
  return Number.isFinite(num) ? num : fallback;
}

function isZipBuffer(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04
  );
}

function decompressZipEntry(compressedSlice, compressionMethod, fileName) {
  if (compressionMethod === 0) {
    return compressedSlice;
  }
  if (compressionMethod === 8) {
    return zlib.inflateRawSync(compressedSlice);
  }
  throw new Error(`Unsupported ZIP compression method (${compressionMethod}) for ${fileName}`);
}

function selectBestXmlEntry(entries) {
  const xmlEntries = entries.filter((entry) => {
    const normalized = entry.fileName.replace(/\\/g, '/');
    const base = normalized.split('/').pop() || '';
    if (!normalized || normalized.endsWith('/')) return false;
    if (normalized.startsWith('__MACOSX/')) return false;
    return base.toLowerCase().endsWith('.xml');
  });

  if (xmlEntries.length === 0) {
    throw new Error('No XML entry found inside ZIP archive');
  }

  // SUNAT ZIPs can bundle a CDR file named R-<ruc>-...xml alongside the actual CPE XML.
  const nonCdr = xmlEntries.find((entry) => {
    const base = entry.fileName.replace(/\\/g, '/').split('/').pop() || '';
    return !/^R-/i.test(base);
  });

  return nonCdr || xmlEntries[0];
}

function readEntriesFromCentralDirectory(buffer) {
  const minEocdOffset = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minEocdOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return null;

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (centralDirOffset >= buffer.length) return null;

  const entries = [];
  let cursor = centralDirOffset;
  for (let i = 0; i < totalEntries && cursor + 46 <= buffer.length; i += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) break;

    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const fileNameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const fileName = buffer.toString('utf8', cursor + 46, cursor + 46 + fileNameLen);
    cursor += 46 + fileNameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > buffer.length) continue;
    if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const lfhNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) continue;

    entries.push({
      fileName,
      compressionMethod,
      compressedSlice: buffer.subarray(dataStart, dataEnd),
    });
  }

  return entries;
}

function readEntriesFromLocalHeaders(buffer) {
  const entries = [];
  let cursor = 0;
  while (cursor + 30 <= buffer.length) {
    if (buffer.readUInt32LE(cursor) !== 0x04034b50) break;
    const flags = buffer.readUInt16LE(cursor + 6);
    const compressionMethod = buffer.readUInt16LE(cursor + 8);
    const compressedSize = buffer.readUInt32LE(cursor + 18);
    const fileNameLen = buffer.readUInt16LE(cursor + 26);
    const extraLen = buffer.readUInt16LE(cursor + 28);
    const fileName = buffer.toString('utf8', cursor + 30, cursor + 30 + fileNameLen);
    const dataStart = cursor + 30 + fileNameLen + extraLen;

    if ((flags & 0x08) !== 0 && compressedSize === 0) {
      throw new Error('ZIP entry uses data descriptor without Central Directory');
    }

    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) break;

    entries.push({
      fileName,
      compressionMethod,
      compressedSlice: buffer.subarray(dataStart, dataEnd),
    });
    cursor = dataEnd;
  }
  return entries;
}

/**
 * Extract the primary .xml document from a ZIP archive buffer.
 * @param {Buffer} buffer
 * @returns {string}
 */
function extractXmlFromZip(buffer) {
  if (!isZipBuffer(buffer)) {
    throw new Error('Invalid ZIP buffer: missing PK\\x03\\x04 header');
  }
  const entries =
    readEntriesFromCentralDirectory(buffer) || readEntriesFromLocalHeaders(buffer);
  const chosen = selectBestXmlEntry(entries);
  const rawXml = decompressZipEntry(
    chosen.compressedSlice,
    chosen.compressionMethod,
    chosen.fileName
  );
  return rawXml.toString('utf8').replace(/^\uFEFF/, '');
}

function resolveTypeCode(root) {
  if (root.localName === 'CreditNote') return '07';
  if (root.localName === 'DebitNote') return '08';
  const typeNode = findChild(root, 'InvoiceTypeCode');
  const code = getText(typeNode).trim();
  return code || '01';
}

function splitDocumentNumber(documentNumber) {
  const dashIdx = documentNumber.indexOf('-');
  if (dashIdx === -1) {
    return { series: '', correlative: documentNumber };
  }
  return {
    series: documentNumber.slice(0, dashIdx).trim(),
    correlative: documentNumber.slice(dashIdx + 1).trim(),
  };
}

function parseSupplier(root) {
  const accountingSupplier = findChild(root, 'AccountingSupplierParty');
  const party = findChild(accountingSupplier, 'Party') || accountingSupplier;
  const partyIdNode = findPath(party, 'PartyIdentification', 'ID');
  const docType = (partyIdNode && partyIdNode.attrs.schemeID
    ? partyIdNode.attrs.schemeID
    : '6'
  ).trim() || '6';
  const docNumber = getText(partyIdNode).trim();
  const registrationName = getText(
    findPath(party, 'PartyLegalEntity', 'RegistrationName')
  ).trim();
  const partyName = getText(findPath(party, 'PartyName', 'Name')).trim();

  return {
    doc_type: docType,
    doc_number: docNumber,
    name: registrationName || partyName,
  };
}

function parseLineItems(root) {
  const lineTags = ['InvoiceLine', 'CreditNoteLine', 'DebitNoteLine'];
  const lineNodes = [];
  for (const tag of lineTags) {
    lineNodes.push(...findChildren(root, tag));
  }

  return lineNodes.map((lineNode) => {
    const itemNode = findChild(lineNode, 'Item');
    const internalCodeRaw = getText(
      findPath(itemNode, 'SellersItemIdentification', 'ID')
    ).trim();
    const descriptions = findChildren(itemNode, 'Description')
      .map((descNode) => getText(descNode).trim())
      .filter(Boolean);

    const qtyNode =
      findChild(lineNode, 'InvoicedQuantity') ||
      findChild(lineNode, 'CreditedQuantity') ||
      findChild(lineNode, 'DebitedQuantity');

    const unitCode = (qtyNode && qtyNode.attrs.unitCode ? qtyNode.attrs.unitCode : '').trim() || 'NIU';
    const quantity = toFloat(getText(qtyNode), 0);

    const unitValue = toFloat(
      getText(findPath(lineNode, 'Price', 'PriceAmount')),
      0
    );

    const lineExtNode = findChild(lineNode, 'LineExtensionAmount');
    const lineExtText = getText(lineExtNode).trim();
    const pricingRefNode = findPath(
      lineNode,
      'PricingReference',
      'AlternativeConditionPrice',
      'PriceAmount'
    );
    const total = lineExtText
      ? toFloat(lineExtText, 0)
      : toFloat(getText(pricingRefNode), 0);

    return {
      internal_code: internalCodeRaw || null,
      description: descriptions.join(' '),
      unit_code: unitCode,
      quantity,
      unit_value: unitValue,
      total,
    };
  });
}

/**
 * Parse a UBL 2.1 XML string into normalized SUNAT document JSON.
 * @param {string} xmlString
 */
function parseUblXml(xmlString) {
  const root = parseXmlTree(xmlString);
  if (!root || !SUPPORTED_ROOT_TAGS.has(root.localName)) {
    const found = root ? root.localName : 'empty';
    throw new Error(`Unsupported or invalid UBL 2.1 root element: ${found}`);
  }

  const documentNumber = getText(findChild(root, 'ID')).trim();
  if (!documentNumber) {
    throw new Error('Missing cbc:ID document number in UBL document');
  }

  const { series, correlative } = splitDocumentNumber(documentNumber);
  const issueDate = getText(findChild(root, 'IssueDate')).trim();
  const currency = getText(findChild(root, 'DocumentCurrencyCode')).trim() || 'PEN';
  const monetaryTotal =
    findChild(root, 'LegalMonetaryTotal') ||
    findChild(root, 'RequestedMonetaryTotal');
  const total = toFloat(getText(findChild(monetaryTotal, 'PayableAmount')), 0);

  return {
    type_code: resolveTypeCode(root),
    document_number: documentNumber,
    series,
    correlative,
    issue_date: issueDate,
    currency,
    total,
    supplier: parseSupplier(root),
    items: parseLineItems(root),
  };
}

/**
 * Parse a Buffer (XML or ZIP) or XML string into a normalized UBL 2.1 document.
 * @param {Buffer|string} input
 */
function parseUblDocument(input) {
  if (Buffer.isBuffer(input)) {
    if (isZipBuffer(input)) {
      return parseUblXml(extractXmlFromZip(input));
    }
    return parseUblXml(input.toString('utf8'));
  }
  if (typeof input === 'string') {
    return parseUblXml(input);
  }
  throw new Error('Expected XML string or Buffer');
}

module.exports = {
  decodeXmlEntities,
  extractXmlFromZip,
  isZipBuffer,
  parseUblXml,
  parseUblDocument,
};
