declare module 'virtual:atmusic-static-manifest' {
  export const STATIC_FILES: ReadonlySet<string>;
  export const STATIC_HEADER_RULES: readonly { pattern: string; headers: readonly (readonly [string, string])[] }[];
}
