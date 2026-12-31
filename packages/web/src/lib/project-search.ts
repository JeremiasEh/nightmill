/** From this many projects on, a search field narrows the list. */
export const SEARCH_PROJECTS_FROM = 6;

/**
 * Whether a project matches what was typed: every word somewhere in its
 * texts (its name, slug, repository, …), case and accents left aside.
 */
export function matchesSearch(
  texts: readonly (string | null | undefined)[],
  query: string,
): boolean {
  const fold = (text: string) =>
    text
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "")
      .toLowerCase();
  const haystack = fold(texts.filter(Boolean).join(" "));
  return fold(query)
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word));
}
