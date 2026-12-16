/**
 * Pure TypeScript Archival Cytometry Standard (.acs) reader & writer.
 * Implements a zero-dependency ZIP archive (Store method 0 + CRC32) containing
 * the ISAC `TOC.xml` manifest alongside `.fcs`, `.wsp`, Gating-ML, and `.flowcyto.json` files.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

/** Create a standard ZIP archive using Store (compression method 0) and exact CRC32. */
export function createZipArchive(entries: readonly ZipEntry[]): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = textEncoder.encode(entry.name);
    const crc = crc32(entry.data);
    const size = entry.data.length;

    // Local file header (30 bytes + name)
    const local = new Uint8Array(30 + nameBytes.length + size);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true); // Version needed to extract (2.0)
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // Method: Store
    lv.setUint16(10, 0, true); // Mod time
    lv.setUint16(12, 0x5821, true); // Mod date
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // Extra field len
    local.set(nameBytes, 30);
    local.set(entry.data, 30 + nameBytes.length);
    localParts.push(local);

    // Central directory header (46 bytes + name)
    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central directory signature
    cv.setUint16(4, 20, true); // Version made by
    cv.setUint16(6, 20, true); // Version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 flag
    cv.setUint16(10, 0, true); // Method: Store
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5821, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // Extra
    cv.setUint16(32, 0, true); // Comment
    cv.setUint16(34, 0, true); // Disk number
    cv.setUint16(36, 0, true); // Internal attrs
    cv.setUint32(38, 0, true); // External attrs
    cv.setUint32(42, offset, true); // Relative offset of local header
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const centralOffset = offset;
  const centralSize = centralParts.reduce((a, b) => a + b.length, 0);

  // End of Central Directory record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, centralOffset, true);
  ev.setUint16(20, 0, true);

  const totalLen = centralOffset + centralSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of centralParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(eocd, pos);
  return out;
}

/** Extract entries from a ZIP archive (supports Store method 0; validates CRC32). */
export function extractZipArchive(input: Uint8Array | ArrayBuffer): Record<string, Uint8Array> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate EOCD signature 0x06054b50 from end
  let eocdPos = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) {
    throw new Error('Invalid ZIP/ACS archive: End of Central Directory not found');
  }

  const entryCount = view.getUint16(eocdPos + 10, true);
  const centralOffset = view.getUint32(eocdPos + 16, true);

  const files: Record<string, Uint8Array> = {};
  let pos = centralOffset;

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > bytes.length || view.getUint32(pos, true) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory entry at offset ${pos}`);
    }
    const method = view.getUint16(pos + 10, true);
    const expectedCrc = view.getUint32(pos + 16, true);
    const compSize = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);

    const name = textDecoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    if (method !== 0) {
      throw new Error(
        `Unsupported ZIP compression method ${method} for entry "${name}" (pure-TS ACS supports Store method 0)`,
      );
    }

    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error(`Invalid local file header for "${name}"`);
    }
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const data = bytes.slice(dataStart, dataStart + compSize);

    const actualCrc = crc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `CRC32 mismatch for "${name}": expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}`,
      );
    }

    files[name] = data;
  }

  return files;
}

export interface AcsTocFileEntry {
  uri: string;
  mimeType: string;
  description?: string;
  associations?: Array<{ with: string; relationship: string }>;
}

export interface AcsArchive {
  tocXml: string;
  tocEntries: AcsTocFileEntry[];
  files: Record<string, Uint8Array>;
}

function escapeXmlAttr(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function unescapeXml(s: string): string {
  return s
    .replaceAll('&quot;', '"')
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&');
}

function inferMimeType(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.fcs') || lower.endsWith('.lmd')) return 'application/vnd.isac.fcs';
  if (lower.endsWith('.wsp') || lower.endsWith('.xml')) return 'application/xml';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  return 'application/octet-stream';
}

export function buildAcsTocXml(entries: readonly AcsTocFileEntry[]): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<toc:TOC xmlns:toc="http://www.isac-net.org/std/ACS/1.0/toc/" version="1.0">',
  ];
  for (const e of entries) {
    const uri = e.uri.startsWith('file:///') ? e.uri : `file:///${e.uri.replace(/^\/+/, '')}`;
    const descAttr = e.description ? ` toc:description="${escapeXmlAttr(e.description)}"` : '';
    if (!e.associations || e.associations.length === 0) {
      lines.push(
        `  <toc:file toc:URI="${escapeXmlAttr(uri)}" toc:mimeType="${escapeXmlAttr(e.mimeType)}"${descAttr}/>`,
      );
    } else {
      lines.push(
        `  <toc:file toc:URI="${escapeXmlAttr(uri)}" toc:mimeType="${escapeXmlAttr(e.mimeType)}"${descAttr}>`,
      );
      for (const a of e.associations) {
        lines.push(
          `    <toc:associated toc:with="${escapeXmlAttr(a.with)}" toc:relationship="${escapeXmlAttr(a.relationship)}"/>`,
        );
      }
      lines.push('  </toc:file>');
    }
  }
  lines.push('</toc:TOC>');
  return lines.join('\n') + '\n';
}

export function parseAcsTocXml(xml: string): AcsTocFileEntry[] {
  const entries: AcsTocFileEntry[] = [];
  const fileRegex = /<(?:toc:)?file\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:toc:)?file>)/gi;
  let match: RegExpExecArray | null;
  while ((match = fileRegex.exec(xml)) !== null) {
    const attrs = match[1];
    const body = match[2] ?? '';
    const uriMatch = /(?:toc:)?URI\s*=\s*"([^"]+)"/i.exec(attrs);
    if (!uriMatch) continue;
    const mimeMatch = /(?:toc:)?mimeType\s*=\s*"([^"]+)"/i.exec(attrs);
    const descMatch = /(?:toc:)?description\s*=\s*"([^"]+)"/i.exec(attrs);

    const associations: Array<{ with: string; relationship: string }> = [];
    const assocRegex = /<(?:toc:)?associated\b([^>]*?)\/>/gi;
    let am: RegExpExecArray | null;
    while ((am = assocRegex.exec(body)) !== null) {
      const aAttrs = am[1];
      const wMatch = /(?:toc:)?with\s*=\s*"([^"]+)"/i.exec(aAttrs);
      const rMatch = /(?:toc:)?relationship\s*=\s*"([^"]+)"/i.exec(aAttrs);
      if (wMatch && rMatch) {
        associations.push({
          with: unescapeXml(wMatch[1]),
          relationship: unescapeXml(rMatch[1]),
        });
      }
    }

    entries.push({
      uri: unescapeXml(uriMatch[1]).replace(/^file:\/\/\//, ''),
      mimeType: mimeMatch ? unescapeXml(mimeMatch[1]) : 'application/octet-stream',
      description: descMatch ? unescapeXml(descMatch[1]) : undefined,
      associations: associations.length > 0 ? associations : undefined,
    });
  }
  return entries;
}

/**
 * Create an ISAC Archival Cytometry Standard (`.acs`) binary archive.
 */
export function writeAcs(
  files: Record<string, Uint8Array>,
  descriptions?: Record<string, string>,
): Uint8Array {
  const tocEntries: AcsTocFileEntry[] = [];
  const zipEntries: ZipEntry[] = [];

  for (const [name, data] of Object.entries(files)) {
    if (name === 'TOC.xml') continue;
    tocEntries.push({
      uri: name,
      mimeType: inferMimeType(name),
      description: descriptions?.[name],
    });
    zipEntries.push({ name, data });
  }

  const tocXml = buildAcsTocXml(tocEntries);
  zipEntries.unshift({ name: 'TOC.xml', data: textEncoder.encode(tocXml) });
  return createZipArchive(zipEntries);
}

/**
 * Parse an ISAC Archival Cytometry Standard (`.acs`) binary archive.
 */
export function parseAcs(input: Uint8Array | ArrayBuffer): AcsArchive {
  const rawFiles = extractZipArchive(input);
  const tocKey = Object.keys(rawFiles).find((k) => k.toLowerCase() === 'toc.xml');
  if (!tocKey) {
    throw new Error('Invalid ACS archive: missing TOC.xml manifest');
  }
  const tocXml = textDecoder.decode(rawFiles[tocKey]);
  const tocEntries = parseAcsTocXml(tocXml);
  const files: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(rawFiles)) {
    if (k !== tocKey) files[k] = v;
  }
  return { tocXml, tocEntries, files };
}
