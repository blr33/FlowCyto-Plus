import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class SecurityError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 403) {
    super(message);
    this.name = 'SecurityError';
    this.statusCode = statusCode;
  }
}

/**
 * Strictly validate an HTTP/WebSocket `Origin` header.
 * Allows ONLY:
 * - Missing Origin (non-browser CLI / MCP / native clients)
 * - `http://localhost` or `http://localhost:<1..65535>`
 * - `http://127.0.0.1` or `http://127.0.0.1:<1..65535>`
 * - `tauri://localhost`
 * - `https://tauri.localhost`
 *
 * Strictly rejects spoofed domains (`http://localhost.evil.com`), `null`,
 * duplicate Origin headers, userinfo `@`, paths, or arbitrary origins.
 */
export function isAllowedOrigin(rawOrigin: string | string[] | undefined): boolean {
  if (rawOrigin === undefined) return true;
  if (Array.isArray(rawOrigin)) {
    if (rawOrigin.length === 0) return true;
    if (rawOrigin.length > 1) return false;
    return isAllowedOrigin(rawOrigin[0]);
  }
  const trimmed = rawOrigin.trim();
  if (trimmed === '' || trimmed.toLowerCase() === 'null') return false;
  // Reject comma-separated duplicate origins or whitespace/userinfo tricks
  if (/[\s,@\\]/.test(trimmed)) return false;

  if (
    trimmed === 'tauri://localhost' ||
    trimmed === 'https://tauri.localhost' ||
    trimmed === 'http://tauri.localhost'
  ) {
    return true;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return false;
  if (parsed.search !== '' || parsed.hash !== '') return false;
  // Ensure raw string had no trailing path/slash spoofing beyond origin
  if (parsed.origin !== trimmed) return false;

  if (
    parsed.hostname !== 'localhost' &&
    parsed.hostname !== '127.0.0.1' &&
    parsed.hostname !== '[::1]'
  ) {
    return false;
  }

  if (parsed.port !== '') {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return false;
    }
  }

  return true;
}

/**
 * Strictly validate HTTP `Host` header against localhost / loopback addresses
 * to prevent DNS rebinding attacks.
 */
export function isAllowedHost(
  rawHost: string | string[] | undefined,
  expectedPort?: number,
): boolean {
  if (!rawHost) return false;
  if (Array.isArray(rawHost)) {
    if (rawHost.length !== 1) return false;
    return isAllowedHost(rawHost[0], expectedPort);
  }
  if (/[\x00-\x1f\x7f]/.test(rawHost)) return false;
  const host = rawHost.trim().toLowerCase();
  if (!host || /[\s/@?#\\]/.test(host)) return false;

  let hostname: string;
  let portStr: string | undefined;

  if (host.startsWith('[')) {
    const closeIdx = host.indexOf(']');
    if (closeIdx < 0) return false;
    const inside = host.slice(1, closeIdx);
    const rest = host.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return false;
      portStr = rest.slice(1);
    }
    try {
      const parsed = new URL(`http://[${inside}]`);
      hostname = parsed.hostname.replace(/^\[|\]$/g, '');
    } catch {
      return false;
    }
  } else {
    const colonIdx = host.indexOf(':');
    if (colonIdx >= 0) {
      if (host.indexOf(':', colonIdx + 1) >= 0) return false;
      hostname = host.slice(0, colonIdx);
      portStr = host.slice(colonIdx + 1);
    } else {
      hostname = host;
    }
  }

  if (hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname !== '::1') {
    return false;
  }

  if (portStr !== undefined) {
    if (!/^[1-9]\d{0,4}$/.test(portStr)) return false;
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    if (expectedPort !== undefined && expectedPort > 0 && port !== expectedPort) {
      return false;
    }
  }

  return true;
}

/**
 * Check raw HTTP headers array (`req.rawHeaders`) for duplicate `Origin` headers
 * (some HTTP parsers merge them or leave multiple entries).
 */
export function hasDuplicateOriginHeader(rawHeaders: readonly string[]): boolean {
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() === 'origin') {
      count++;
      if (count > 1) return true;
    }
  }
  return false;
}

/** Constant-time bearer token check for Streamable HTTP MCP endpoints. */
export function verifyBearerToken(
  authHeader: string | string[] | undefined,
  expectedToken: string | undefined,
): boolean {
  if (expectedToken === undefined) return true;
  // Fail closed when token is configured as empty or whitespace-only (e.g. FLOWCYTO_MCP_TOKEN="").
  if (expectedToken.trim().length === 0) return false;
  if (!authHeader || Array.isArray(authHeader)) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const provided = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

/**
 * Resolve a directory path to its canonical realpath, walking up to the nearest existing
 * ancestor when the target does not yet exist (e.g. non-existent roots under macOS `/tmp`).
 */
export function resolveCanonicalPath(targetPath: string): string {
  const raw = path.resolve(targetPath);
  if (fs.existsSync(raw)) {
    return fs.realpathSync(raw);
  }
  let cur = path.dirname(raw);
  const tail: string[] = [path.basename(raw)];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  const realAncestor = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
  return path.join(realAncestor, ...tail);
}

/**
 * Resolve a user-supplied file path safely inside `rootDir`, preventing directory traversal (`..`),
 * NUL bytes, external absolute paths, and symlink escapes outside `rootDir`.
 */
export function resolveSafeWorkspacePath(rootDir: string, userPath: string): string {
  if (!userPath || userPath.includes('\0')) {
    throw new SecurityError('Invalid file path: empty or contains NUL byte', 400);
  }
  const rawRoot = path.resolve(rootDir);
  const canonicalRoot = resolveCanonicalPath(rawRoot);

  let candidate = path.isAbsolute(userPath)
    ? path.resolve(userPath)
    : path.resolve(canonicalRoot, userPath);

  const canonicalPrefix = canonicalRoot.endsWith(path.sep)
    ? canonicalRoot
    : canonicalRoot + path.sep;
  const rawPrefix = rawRoot.endsWith(path.sep) ? rawRoot : rawRoot + path.sep;

  const isInside = (target: string): boolean =>
    target === canonicalRoot || target.startsWith(canonicalPrefix);

  // If rootDir itself traverses a symlink (e.g. macOS /tmp -> /private/tmp) and the caller
  // supplied an absolute path through that same symlinked root, map it onto canonicalRoot
  // before containment checks (all subsequent lstat/realpath checks still enforce containment).
  if (
    !isInside(candidate) &&
    path.isAbsolute(userPath) &&
    rawRoot !== canonicalRoot &&
    (candidate === rawRoot || candidate.startsWith(rawPrefix))
  ) {
    candidate = path.join(canonicalRoot, path.relative(rawRoot, candidate));
  }

  if (!isInside(candidate)) {
    throw new SecurityError(
      `Path traversal blocked: "${userPath}" resolves outside workspace root`,
      403,
    );
  }

  // Check lstat first so dangling symlinks pointing outside rootDir cannot slip past existsSync()
  let lstat: fs.Stats | null = null;
  try {
    lstat = fs.lstatSync(candidate);
  } catch {
    lstat = null;
  }

  if (lstat !== null) {
    if (lstat.isSymbolicLink() && !fs.existsSync(candidate)) {
      const linkTarget = fs.readlinkSync(candidate);
      const resolvedLink = path.resolve(path.dirname(candidate), linkTarget);
      if (!isInside(resolvedLink)) {
        throw new SecurityError(
          `Dangling symlink escape blocked: "${userPath}" points outside workspace root`,
          403,
        );
      }
      throw new SecurityError(
        `Dangling symlink blocked: "${userPath}" target does not exist`,
        403,
      );
    }
    const realTarget = fs.realpathSync(candidate);
    if (!isInside(realTarget)) {
      throw new SecurityError(
        `Symlink escape blocked: "${userPath}" points outside workspace root`,
        403,
      );
    }
    return realTarget;
  }

  // For non-existent write targets, resolve nearest existing ancestor to prevent symlink dir escape
  let cur = path.dirname(candidate);
  const tail: string[] = [path.basename(candidate)];
  while (!fs.existsSync(cur)) {
    // Also reject dangling symlink intermediate directories
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new SecurityError(
          `Dangling symlink ancestor blocked: "${userPath}"`,
          403,
        );
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  const realAncestor = fs.existsSync(cur) ? fs.realpathSync(cur) : path.resolve(cur);
  const resolved = path.join(realAncestor, ...tail);
  if (!isInside(resolved)) {
    throw new SecurityError(
      `Path traversal blocked: "${userPath}" ancestor escapes workspace root`,
      403,
    );
  }
  return resolved;
}
