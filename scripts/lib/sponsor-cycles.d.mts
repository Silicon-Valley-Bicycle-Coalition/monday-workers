export interface LedgerGift { itemId: string; date: string; cents: number; type: string; status: string }
export interface Cycle { year: number; event: string }
export function ledgerGifts(json: string | null | undefined, types: readonly string[]): LedgerGift[];
export function parseCycle(text: string | null | undefined): Cycle | null;
export function parseCycles(text: string | null | undefined): Cycle[];
export function mapEvent(event: string, table: Record<string, string>): string | null;
