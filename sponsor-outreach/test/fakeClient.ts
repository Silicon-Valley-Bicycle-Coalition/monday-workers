// An in-memory OutreachMondayClient for the Build list tests: boards as plain records, and every
// write recorded so a test can prove what was (or wasn't) written.
import type { BuildWrite, OrgWithLedger, OutreachMondayClient } from '../src/monday/client';
import type { PipelineBoard } from '../src/config';
import type { AffiliationRecord, OutreachItem, PipelineRecord } from '../src/segment';

export class FakeOutreachClient implements OutreachMondayClient {
  boardId = '100';
  items = new Map<string, OutreachItem>();
  orgs: OrgWithLedger[] = [];
  cycles = new Map<string, string | null>();
  pipelines = new Map<string, PipelineRecord[]>();
  contacts: AffiliationRecord[] = [];
  people = new Map<string, boolean>();
  builds: { itemId: string; write: BuildWrite }[] = [];
  excludedWrites: { itemId: string; text: string }[] = [];
  updates: { itemId: string; body: string }[] = [];
  failUpdateWith: Error | null = null;

  async readOutreachItem(itemId: string) {
    const item = this.items.get(itemId);
    return item === undefined ? null : { boardId: this.boardId, item: structuredClone(item) };
  }
  async listOrganizations() { return this.orgs; }
  async donationCycles(ids: string[]) {
    return new Map(ids.filter((id) => this.cycles.has(id)).map((id) => [id, this.cycles.get(id) ?? null] as const));
  }
  async listPipeline(board: PipelineBoard) { return this.pipelines.get(board.boardId) ?? []; }
  async listSponsorContacts() { return this.contacts; }
  async personDoNotSolicit(ids: string[]) {
    return new Map(ids.filter((id) => this.people.has(id)).map((id) => [id, this.people.get(id)!] as const));
  }
  async writeBuild(itemId: string, write: BuildWrite) {
    this.builds.push({ itemId, write });
    const item = this.items.get(itemId)!;
    if (write.companies !== undefined) item.companies = write.companies;
    item.recipients = write.recipients;
    item.excluded = write.excluded;
  }
  async writeExcluded(itemId: string, text: string) {
    this.excludedWrites.push({ itemId, text });
    this.items.get(itemId)!.excluded = text;
  }
  async postUpdate(itemId: string, body: string) {
    if (this.failUpdateWith) throw this.failUpdateWith;
    this.updates.push({ itemId, body });
  }
}
