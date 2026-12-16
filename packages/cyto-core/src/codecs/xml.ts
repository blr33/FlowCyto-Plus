/**
 * Compact, zero-dependency, pure-TypeScript XML parser & serializer
 * for Gating-ML 2.0, FlowJo .wsp, ACS TOC.xml, and GraphPad Prism .pzfx.
 */

export interface XmlNode {
  tag: string;
  localName: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

export function escapeXml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function unescapeXml(s: string): string {
  return s
    .replaceAll('&apos;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&');
}

function getLocalName(tag: string): string {
  const idx = tag.indexOf(':');
  return idx >= 0 ? tag.slice(idx + 1) : tag;
}

export function getAttr(node: XmlNode, name: string): string | undefined {
  if (name in node.attrs) return node.attrs[name];
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(node.attrs)) {
    if (k.toLowerCase() === lower || getLocalName(k).toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}

export function findChildren(node: XmlNode, localName: string): XmlNode[] {
  const lower = localName.toLowerCase();
  return node.children.filter((c) => c.localName.toLowerCase() === lower);
}

export function findChild(node: XmlNode, localName: string): XmlNode | undefined {
  const lower = localName.toLowerCase();
  return node.children.find((c) => c.localName.toLowerCase() === lower);
}

export function findDescendants(node: XmlNode, localName: string): XmlNode[] {
  const lower = localName.toLowerCase();
  const out: XmlNode[] = [];
  const walk = (n: XmlNode) => {
    for (const c of n.children) {
      if (c.localName.toLowerCase() === lower) out.push(c);
      walk(c);
    }
  };
  walk(node);
  return out;
}

export function parseXml(xml: string): XmlNode {
  const len = xml.length;
  let pos = 0;

  const skipWs = () => {
    while (pos < len && /\s/.test(xml[pos])) pos++;
  };

  const skipCommentsAndDecl = () => {
    while (pos < len) {
      skipWs();
      if (xml.startsWith('<?', pos)) {
        const end = xml.indexOf('?>', pos + 2);
        pos = end >= 0 ? end + 2 : len;
      } else if (xml.startsWith('<!--', pos)) {
        const end = xml.indexOf('-->', pos + 4);
        pos = end >= 0 ? end + 3 : len;
      } else if (xml.startsWith('<!DOCTYPE', pos) || xml.startsWith('<!doctype', pos)) {
        const end = xml.indexOf('>', pos + 9);
        pos = end >= 0 ? end + 1 : len;
      } else {
        break;
      }
    }
  };

  const readName = (): string => {
    const start = pos;
    while (pos < len && !/[\s/>=]/.test(xml[pos])) pos++;
    return xml.slice(start, pos);
  };

  const parseElement = (): XmlNode => {
    skipCommentsAndDecl();
    if (xml[pos] !== '<') {
      throw new Error(`Expected '<' at offset ${pos}`);
    }
    pos++; // '<'
    const tag = readName();
    const attrs: Record<string, string> = {};

    while (pos < len) {
      skipWs();
      if (xml.startsWith('/>', pos)) {
        pos += 2;
        return { tag, localName: getLocalName(tag), attrs, children: [], text: '' };
      }
      if (xml[pos] === '>') {
        pos++;
        break;
      }
      const attrName = readName();
      if (!attrName) {
        pos++;
        continue;
      }
      skipWs();
      let attrVal = '';
      if (xml[pos] === '=') {
        pos++;
        skipWs();
        const quote = xml[pos];
        if (quote === '"' || quote === "'") {
          pos++;
          const start = pos;
          const end = xml.indexOf(quote, start);
          if (end < 0) throw new Error(`Unterminated attribute value for ${attrName}`);
          attrVal = unescapeXml(xml.slice(start, end));
          pos = end + 1;
        } else {
          const start = pos;
          while (pos < len && !/[\s/>]/.test(xml[pos])) pos++;
          attrVal = unescapeXml(xml.slice(start, pos));
        }
      }
      attrs[attrName] = attrVal;
    }

    const children: XmlNode[] = [];
    let textParts: string[] = [];

    while (pos < len) {
      if (xml.startsWith('</', pos)) {
        const closeEnd = xml.indexOf('>', pos + 2);
        pos = closeEnd >= 0 ? closeEnd + 1 : len;
        break;
      }
      if (xml.startsWith('<!--', pos)) {
        const end = xml.indexOf('-->', pos + 4);
        pos = end >= 0 ? end + 3 : len;
      } else if (xml.startsWith('<![CDATA[', pos)) {
        const end = xml.indexOf(']]>', pos + 9);
        if (end < 0) throw new Error('Unterminated CDATA');
        textParts.push(xml.slice(pos + 9, end));
        pos = end + 3;
      } else if (xml[pos] === '<') {
        children.push(parseElement());
      } else {
        const nextLt = xml.indexOf('<', pos);
        const raw = nextLt >= 0 ? xml.slice(pos, nextLt) : xml.slice(pos);
        textParts.push(unescapeXml(raw));
        pos = nextLt >= 0 ? nextLt : len;
      }
    }

    return {
      tag,
      localName: getLocalName(tag),
      attrs,
      children,
      text: textParts.join('').trim(),
    };
  };

  return parseElement();
}
