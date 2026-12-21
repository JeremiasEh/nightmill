/** Documents, not code: what is under `docs/` or `architecture/`, and text or model files. */
const DOCUMENT = /^(docs|architecture)\/|\.(md|mdx|markdown|adoc|rst|txt|c4|likec4)$/i;

/**
 * Whether a stage writes only documents: all it `delivers` is under `docs/`
 * or `architecture/`, or a text or model file. What else it delivers may be
 * code, such as `src/`.
 */
export function deliversDocuments(delivers: readonly string[] | undefined): boolean {
  return (
    delivers !== undefined && delivers.length > 0 && delivers.every((path) => DOCUMENT.test(path))
  );
}
