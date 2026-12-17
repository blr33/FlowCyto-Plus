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
  return s.replace(
    /&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/g,
    (match, dec: string | undefined, hex: string | undefined, named: string | undefined) => {
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        if (cp >= 0 && cp <= 0x10ffff) {
          try {
            return String.fromCodePoint(cp);
          } catch {
            return match;
          }
        }
        return match;
      }
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        if (cp >= 0 && cp <= 0x10ffff) {
          try {
            return String.fromCodePoint(cp);
          } catch {
            return match;
          }
        }
        return match;
      }
      switch (named) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        default:
          return match;
      }
    },
  );
}

function getLocalName(tag: string): string {
  const idx = tag.indexOf(':');
  return idx >= 0 ? tag.slice(idx + 1) : tag;
}

export function getAttr(node: XmlNode, name: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(node.attrs, name)) return node.attrs[name];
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
  const stack: XmlNode[] = [];
  for (let i = node.children.length - 1; i >= 0; i--) {
    stack.push(node.children[i]);
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.localName.toLowerCase() === lower) out.push(cur);
    for (let i = cur.children.length - 1; i >= 0; i--) {
      stack.push(cur.children[i]);
    }
  }
  return out;
}

export const MAX_XML_DEPTH = 512;

export function parseXml(xml: string): XmlNode {
  const len = xml.length;
  let pos = 0;

  const skipWs = () => {
    while (pos < len && /\s/.test(xml[pos])) pos++;
  };

  const skipDoctype = () => {
    pos += 9; // '<!DOCTYPE'
    let bracketDepth = 0;
    while (pos < len) {
      const ch = xml[pos];
      if (ch === '"' || ch === "'") {
        pos++;
        const endQ = xml.indexOf(ch, pos);
        if (endQ < 0) throw new Error('Unterminated quoted string in DOCTYPE declaration');
        pos = endQ + 1;
      } else if (ch === '[') {
        bracketDepth++;
        pos++;
      } else if (ch === ']') {
        if (bracketDepth > 0) bracketDepth--;
        pos++;
      } else if (ch === '>' && bracketDepth === 0) {
        pos++;
        return;
      } else {
        pos++;
      }
    }
    throw new Error('Unterminated DOCTYPE declaration');
  };

  const skipCommentsAndDecl = () => {
    while (pos < len) {
      skipWs();
      if (xml.startsWith('<?', pos)) {
        const end = xml.indexOf('?>', pos + 2);
        if (end < 0) throw new Error('Unterminated XML processing instruction');
        pos = end + 2;
      } else if (xml.startsWith('<!--', pos)) {
        const end = xml.indexOf('-->', pos + 4);
        if (end < 0) throw new Error('Unterminated XML comment');
        pos = end + 3;
      } else if (
        xml.slice(pos, pos + 9).toUpperCase() === '<!DOCTYPE' &&
        (pos + 9 >= len || /[\s[>]/.test(xml[pos + 9]))
      ) {
        skipDoctype();
      } else {
        break;
      }
    }
  };

  const readName = (): string => {
    const start = pos;
    while (pos < len && !/[\s/>=<]/.test(xml[pos])) pos++;
    return xml.slice(start, pos);
  };

  const parseOpeningTag = (): { node: XmlNode; selfClosing: boolean } => {
    if (xml[pos] !== '<') {
      throw new Error(`Expected '<' at offset ${pos}`);
    }
    pos++; // '<'
    const tag = readName();
    if (!tag) {
      throw new Error(`Empty or invalid XML tag name at offset ${pos}`);
    }
    const attrs: Record<string, string> = {};
    let selfClosing = false;
    let closed = false;

    while (pos < len) {
      skipWs();
      if (xml.startsWith('/>', pos)) {
        pos += 2;
        selfClosing = true;
        closed = true;
        break;
      }
      if (xml[pos] === '>') {
        pos++;
        closed = true;
        break;
      }
      const attrName = readName();
      if (!attrName) {
        throw new Error(`Unexpected character "${xml[pos]}" inside tag <${tag}> at offset ${pos}`);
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
      Object.defineProperty(attrs, attrName, {
        value: attrVal,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }

    if (!closed) {
      throw new Error(`Unterminated opening tag <${tag}>`);
    }

    return {
      node: { tag, localName: getLocalName(tag), attrs, children: [], text: '' },
      selfClosing,
    };
  };

  skipCommentsAndDecl();
  if (pos >= len || xml[pos] !== '<') {
    throw new Error(`Expected '<' at offset ${pos}`);
  }

  const first = parseOpeningTag();
  if (first.selfClosing) {
    return first.node;
  }

  const stack: Array<{ node: XmlNode; textParts: string[] }> = [
    { node: first.node, textParts: [] },
  ];

  while (stack.length > 0) {
    if (pos >= len) {
      const unclosed = stack[stack.length - 1].node.tag;
      throw new Error(`Unclosed XML tag <${unclosed}>`);
    }

    const top = stack[stack.length - 1];

    if (xml.startsWith('</', pos)) {
      pos += 2;
      skipWs();
      const closeTag = readName();
      skipWs();
      if (pos >= len || xml[pos] !== '>') {
        throw new Error(`Malformed closing tag </${closeTag}> at offset ${pos}`);
      }
      pos++;
      if (closeTag !== top.node.tag) {
        throw new Error(`Mismatched closing tag </${closeTag}> for <${top.node.tag}>`);
      }
      top.node.text = top.textParts.join('').trim();
      stack.pop();
      if (stack.length === 0) {
        return top.node;
      }
      stack[stack.length - 1].node.children.push(top.node);
    } else if (xml.startsWith('<!--', pos)) {
      const end = xml.indexOf('-->', pos + 4);
      if (end < 0) throw new Error('Unterminated XML comment');
      pos = end + 3;
    } else if (xml.startsWith('<![CDATA[', pos)) {
      const end = xml.indexOf(']]>', pos + 9);
      if (end < 0) throw new Error('Unterminated CDATA');
      top.textParts.push(xml.slice(pos + 9, end));
      pos = end + 3;
    } else if (xml.startsWith('<?', pos)) {
      const end = xml.indexOf('?>', pos + 2);
      if (end < 0) throw new Error('Unterminated XML processing instruction');
      pos = end + 2;
    } else if (xml[pos] === '<') {
      const child = parseOpeningTag();
      if (child.selfClosing) {
        top.node.children.push(child.node);
      } else {
        if (stack.length >= MAX_XML_DEPTH) {
          throw new Error(`XML nesting depth exceeds maximum (${MAX_XML_DEPTH})`);
        }
        stack.push({ node: child.node, textParts: [] });
      }
    } else {
      const nextLt = xml.indexOf('<', pos);
      const raw = nextLt >= 0 ? xml.slice(pos, nextLt) : xml.slice(pos);
      top.textParts.push(unescapeXml(raw));
      pos = nextLt >= 0 ? nextLt : len;
    }
  }

  return first.node;
}
