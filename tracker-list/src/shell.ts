import { escapeHtml } from './render';

/**
 * Puts `fragment` inside the placeholder element of a Squarespace page's HTML. Staff add the
 * placeholder once, in a Code Block on the shell page: <div id="svbc-tracker-list"></div>.
 * Returns null when the placeholder isn't there, so the caller can fall back to a standalone page.
 */
export function injectFragment(shellHtml: string, placeholderId: string, fragment: string): string | null {
  const id = escapeHtml(placeholderId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const open = new RegExp(`<div\\b[^>]*\\bid=["']${id}["'][^>]*>`, 'i');
  const m = open.exec(shellHtml);
  if (!m) return null;
  const at = m.index + m[0].length;
  return shellHtml.slice(0, at) + fragment + shellHtml.slice(at);
}
