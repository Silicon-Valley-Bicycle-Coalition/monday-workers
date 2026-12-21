import type { MondayClient } from '../monday/client';
import type { AliasStore } from '../db/aliases';
import type { BenevityImportConfig } from '../types';

export type OrganizationResolution =
  | { status: 'resolved'; organizationItemId: string }
  | { status: 'unresolved'; reason: string };

function exactlyOne(items: { id: string; name: string }[], expectedName: string): string | null {
  const matches = items.filter((item) => item.name.toLowerCase() === expectedName.toLowerCase());
  return matches.length === 1 ? matches[0]!.id : null; // guarded by matches.length === 1 above
}

// Whether a company is one of the names in an Also known as value, ignoring case and surrounding
// spaces. Semicolons separate the names because company names contain commas.
function isListed(alsoKnownAs: string, companyName: string): boolean {
  const wanted = companyName.trim().toLowerCase();
  return wanted !== '' && alsoKnownAs.split(';').some((name) => name.trim().toLowerCase() === wanted);
}

export async function resolveOrganization(
  mondayClient: MondayClient,
  aliasStore: AliasStore,
  config: BenevityImportConfig,
  companyName: string
): Promise<OrganizationResolution> {
  const boardId = config.monday.boards.organizations;
  if (boardId === null) {
    throw new Error('config: monday.boards.organizations is not configured');
  }

  const exact = await mondayClient.findItemsByName(boardId, companyName);
  const exactId = exactlyOne(exact, companyName);
  if (exactId) return { status: 'resolved', organizationItemId: exactId };
  if (exact.length > 1) {
    return { status: 'unresolved', reason: `"${companyName}" matches ${exact.length} Organizations by name` };
  }

  const learnedId = await aliasStore.getAlias(companyName);
  if (learnedId) return { status: 'resolved', organizationItemId: learnedId };

  const alsoKnownAsColumn = config.benevityImport.organizationsAlsoKnownAsColumn;
  if (alsoKnownAsColumn && companyName.trim() !== '') {
    const candidates = await mondayClient.findItemsContainingText(boardId, alsoKnownAsColumn, companyName.trim());
    const listed = candidates.filter((item) => isListed(item.text, companyName));
    if (listed.length === 1) return { status: 'resolved', organizationItemId: listed[0]!.id }; // guarded by listed.length === 1
    if (listed.length > 1) {
      return {
        status: 'unresolved',
        reason: `"${companyName}" is in Also known as on ${listed.length} Organizations: keep it on one, then Retry`,
      };
    }
  }

  // Own keys only: the company name comes from the report, and "constructor" must not find Object's.
  const aliases = config.benevityImport.organizationAliases;
  const configAlias = Object.prototype.hasOwnProperty.call(aliases, companyName) ? aliases[companyName] : undefined;
  if (configAlias) {
    const aliased = await mondayClient.findItemsByName(boardId, configAlias);
    const aliasedId = exactlyOne(aliased, configAlias);
    if (aliasedId) return { status: 'resolved', organizationItemId: aliasedId };
  }

  const fix = alsoKnownAsColumn ? ". Add that name to the right Organization's Also known as, then Retry" : '';
  return { status: 'unresolved', reason: `no Organization matches "${companyName}"${fix}` };
}
