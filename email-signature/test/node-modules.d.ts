// The few Node built-ins test/d1.ts uses. The Worker's types are @cloudflare/workers-types, which
// has no Node typings; declaring these keeps @types/node (and a lockfile change) out of the Worker.
declare module 'node:sqlite' {
  export type SQLInputValue = null | number | bigint | string | Uint8Array;
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): {
      get(...params: SQLInputValue[]): unknown;
      all(...params: SQLInputValue[]): unknown[];
      run(...params: SQLInputValue[]): { changes: number | bigint };
    };
  }
}
declare module 'node:fs' {
  export function readdirSync(path: string): string[];
  export function readFileSync(path: string, encoding: 'utf8'): string;
}
declare module 'node:path' {
  export function join(...parts: string[]): string;
}
interface ImportMeta {
  dirname: string;
}
