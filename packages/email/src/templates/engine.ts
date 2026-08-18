/**
 * Simple, provider-agnostic template interpolation — the FREE template
 * primitive. Every provider gets `{{variable}}` substitution for free because it
 * happens here in the core, before any adapter sees the message. A provider's
 * OWN native template system (SendGrid dynamic templates, Mailgun stored
 * templates, …) is exposed via the escape hatch (`message.providerOptions`)
 * rather than reimplemented — see the README.
 *
 * Syntax: `{{ name }}` (whitespace tolerant). Values are stringified; `null` /
 * `undefined` render as empty. Dotted paths (`{{ user.name }}`) index nested
 * objects. Unknown variables render empty and are collected for optional strict
 * checking by the caller.
 */

const PLACEHOLDER = /\{\{\s*([\w.]+)\s*\}\}/g;

/** Interpolate `{{var}}` placeholders in a single string. */
export function interpolate(template: string, variables: Record<string, unknown>): string {
  return template.replace(PLACEHOLDER, (_match, path: string) => {
    const value = resolvePath(variables, path);
    return value === undefined || value === null ? "" : String(value);
  });
}

/** The variable names referenced by a template string (deduped, in order). */
export function extractVariables(template: string): string[] {
  const names: string[] = [];
  for (const match of template.matchAll(PLACEHOLDER)) {
    const name = match[1]!;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * Interpolate the human-visible fields of a message-like object. Returns a new
 * object; only defined string fields are touched. Used by the facade for inline
 * `variables` and by the template store when rendering a stored template.
 */
export function interpolateFields<T extends { subject?: string; html?: string; text?: string }>(
  fields: T,
  variables: Record<string, unknown>,
): T {
  const out = { ...fields };
  if (typeof out.subject === "string") out.subject = interpolate(out.subject, variables);
  if (typeof out.html === "string") out.html = interpolate(out.html, variables);
  if (typeof out.text === "string") out.text = interpolate(out.text, variables);
  return out;
}

/** Resolve a dotted path (`a.b.c`) against a nested object; undefined if missing. */
function resolvePath(source: Record<string, unknown>, path: string): unknown {
  if (path in source) return source[path]; // fast path & supports literal dotted keys
  let current: unknown = source;
  for (const key of path.split(".")) {
    if (current === null || current === undefined || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}
