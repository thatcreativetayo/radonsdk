/**
 * A deliberately tiny XML reader for the handful of S3 response documents the
 * adapters need to read: `ListBucketResult`, `InitiateMultipartUploadResult`,
 * `CompleteMultipartUploadResult`, `CopyObjectResult`, and `<Error>`. It is NOT
 * a general XML parser — it extracts text between named tags, which is all the
 * S3 wire format requires here, and keeps the SDK zero-dependency.
 *
 * S3 responses are flat and machine-generated (no attributes we care about, no
 * mixed content, no namespaces on the elements we read), so tag-scoped text
 * extraction is safe and predictable for these specific documents.
 */

/** The text content of the first `<tag>…</tag>`, XML-entity-decoded, or undefined. */
export function xmlText(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml);
  return match ? decodeXmlEntities(match[1]!) : undefined;
}

/** The text content of every `<tag>…</tag>`, in document order, entity-decoded. */
export function xmlTextAll(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g");
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) out.push(decodeXmlEntities(m[1]!));
  return out;
}

/**
 * The raw inner XML of every `<tag>…</tag>` block (NOT entity-decoded), for
 * repeated container elements like `<Contents>` whose children you then read
 * with {@link xmlText}.
 */
export function xmlBlocks(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g");
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) out.push(m[1]!);
  return out;
}

/** Decode the five predefined XML entities (S3 uses these in keys/tokens). */
export function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Encode text for safe inclusion in an XML element (e.g. multipart part ETags). */
export function encodeXmlEntities(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
