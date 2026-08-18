import { TemplateInvalidError, TemplateNotFoundError } from "../errors.js";
import { interpolateFields } from "./engine.js";

/**
 * A named, reusable email template. At least one of `subject` / `html` / `text`
 * must be present. Fields may contain `{{variable}}` placeholders that are
 * interpolated at render time.
 */
export interface EmailTemplate {
  /** Stable id referenced by `message.template.id`. */
  id: string;
  subject?: string;
  html?: string;
  text?: string;
  /** Optional human label / description, for tooling. */
  description?: string;
}

/** The rendered output of a template + variables. */
export interface RenderedTemplate {
  subject?: string;
  html?: string;
  text?: string;
}

/**
 * Pluggable storage for managed templates. The default is in-memory; a consumer
 * can back this with a database. NOTE: managing templates (register/update/
 * delete) is a Pro feature — the facade gates the mutating calls behind a
 * verified license. The store interface itself is neutral.
 */
export interface TemplateStore {
  get(id: string): Promise<EmailTemplate | undefined> | EmailTemplate | undefined;
  set(template: EmailTemplate): Promise<void> | void;
  delete(id: string): Promise<boolean> | boolean;
  list(): Promise<EmailTemplate[]> | EmailTemplate[];
}

/** Default in-memory {@link TemplateStore}. */
export class InMemoryTemplateStore implements TemplateStore {
  private readonly templates = new Map<string, EmailTemplate>();

  get(id: string): EmailTemplate | undefined {
    return this.templates.get(id);
  }
  set(template: EmailTemplate): void {
    this.templates.set(template.id, template);
  }
  delete(id: string): boolean {
    return this.templates.delete(id);
  }
  list(): EmailTemplate[] {
    return [...this.templates.values()];
  }
}

/** Validate a template has an id and at least one content field. */
export function assertValidTemplate(template: EmailTemplate): void {
  if (!template.id) throw new TemplateInvalidError("A template must have an `id`.");
  if (!template.subject && !template.html && !template.text) {
    throw new TemplateInvalidError(
      `Template "${template.id}" must define at least one of subject / html / text.`,
    );
  }
}

/**
 * Load a template by id from a store and interpolate `variables` into it. Throws
 * {@link TemplateNotFoundError} if the id is unknown. Pure with respect to the
 * store (read-only) — used at send time, which is why sending with a stored
 * template only needs the store to have been populated (a Pro action).
 */
export async function renderTemplate(
  store: TemplateStore,
  id: string,
  variables: Record<string, unknown>,
): Promise<RenderedTemplate> {
  const template = await store.get(id);
  if (!template) throw new TemplateNotFoundError(id);
  const { subject, html, text } = interpolateFields(
    { subject: template.subject, html: template.html, text: template.text },
    variables,
  );
  return { subject, html, text };
}
