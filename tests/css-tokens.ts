// Stylesheet tokens for the source-text tests. The stylesheet defines every colour and size once in :root and uses var(--name)
// everywhere else, so a check that reads rules as text would otherwise see "var(--text-sm)" instead of a size it can judge.
// resolveTokens() writes each var(--name) as the value declared for --name in the first :root rule (following tokens that point
// at other tokens). A var() with no declaration is left as written, so the size checks still report it as "cannot be checked".

/** The tokens declared in the stylesheet's first :root rule, as written (a value may itself be a var()). */
export function rootTokens(css: string): Map<string, string> {
  const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const root = code.match(/(?:^|\})\s*:root\s*\{([^{}]*)\}/);
  const tokens = new Map<string, string>();
  if (root) for (const m of root[1].matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) tokens.set(m[1], m[2].trim());
  return tokens;
}

function resolveWith(tokens: Map<string, string>, text: string, depth = 0): string {
  return depth > 10 ? text : text.replace(/var\(--([\w-]+)\)/g, (all, name: string) => (tokens.has(name) ? resolveWith(tokens, tokens.get(name)!, depth + 1) : all));
}

/** The stylesheet with every var(--name) replaced by its :root value. Comments and everything else are kept as they are. */
export function resolveTokens(css: string): string {
  return resolveWith(rootTokens(css), css);
}

/** A token's final value, or null if it is not declared. */
export function tokenValue(css: string, name: string): string | null {
  const tokens = rootTokens(css);
  return tokens.has(name) ? resolveWith(tokens, `var(--${name})`) : null;
}
