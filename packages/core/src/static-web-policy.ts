import { matchSpaRoute } from './spa-routes';

const HEX = /^[0-9a-f]{2}$/i;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
/** Asset path guard used by the Rust oracle: decode once, reject separators/percent and dot segments. */
export function safeWebPath(rawPath: string): string | null {
  const bytes: number[] = [];
  for (let i = 0; i < rawPath.length; ) {
    let byte: number;
    if (rawPath[i] === '%') {
      const hex = rawPath.slice(i + 1, i + 3);
      if (!HEX.test(hex)) return null;
      byte = Number.parseInt(hex, 16);
      if (byte === 0x2f || byte === 0x5c || byte === 0x25) return null;
      i += 3;
    } else {
      byte = rawPath.charCodeAt(i++);
      if (byte > 0x7f) return null;
    }
    if (byte < 0x20 || byte === 0x7f || byte === 0x5c) return null;
    bytes.push(byte);
  }
  try {
    const path = utf8.decode(new Uint8Array(bytes));
    return path.startsWith('/') && !path.split('/').some((part) => part === '.' || part === '..') ? path : null;
  } catch {
    return null;
  }
}

export function isSpaWebPath(path: string): boolean {
  return matchSpaRoute(path) !== undefined;
}

/** Node host name retained for callers and Rust-oracle compatibility. */
export const safeStaticPath = safeWebPath;
