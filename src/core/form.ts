import { randomBytes } from "node:crypto";

/**
 * Build a `multipart/form-data` request body by hand — the media/CDN providers
 * (ImageKit, Cloudinary) require multipart uploads, and Radon is zero-dependency
 * so there's no `form-data` package to lean on. Returns the assembled body bytes
 * plus the exact `Content-Type` header (with boundary) to send.
 */
export interface MultipartField {
  name: string;
  value: string;
}

export interface MultipartFile {
  /** Form field name (e.g. "file"). */
  name: string;
  /** Filename to declare in the part. */
  filename: string;
  /** File bytes. */
  content: Buffer;
  /** MIME type of the file part. */
  contentType?: string;
}

export interface MultipartBody {
  body: Buffer;
  contentType: string;
}

/** Assemble text fields + one file part into a multipart/form-data body. */
export function multipartFormData(fields: MultipartField[], file?: MultipartFile): MultipartBody {
  const boundary = `----RadonFormBoundary${randomBytes(12).toString("hex")}`;
  const parts: Buffer[] = [];
  const CRLF = "\r\n";

  for (const field of fields) {
    parts.push(
      Buffer.from(
        `--${boundary}${CRLF}` +
          `Content-Disposition: form-data; name="${field.name}"${CRLF}${CRLF}` +
          `${field.value}${CRLF}`,
        "utf8",
      ),
    );
  }

  if (file) {
    parts.push(
      Buffer.from(
        `--${boundary}${CRLF}` +
          `Content-Disposition: form-data; name="${file.name}"; filename="${file.filename}"${CRLF}` +
          `Content-Type: ${file.contentType ?? "application/octet-stream"}${CRLF}${CRLF}`,
        "utf8",
      ),
    );
    parts.push(file.content);
    parts.push(Buffer.from(CRLF, "utf8"));
  }

  parts.push(Buffer.from(`--${boundary}--${CRLF}`, "utf8"));

  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}
