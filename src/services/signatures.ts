import { S3Client } from "bun";

/**
 * Neon Object Storage (S3-compatible, branch-scoped). Credentials come from
 * `neon env pull`. The NEON_STORAGE_* names take precedence because Vercel
 * reserves some AWS_* variable names for its own runtime.
 */
function storageEnv(name: "ACCESS_KEY_ID" | "SECRET_ACCESS_KEY" | "ENDPOINT_URL_S3" | "REGION") {
  return process.env[`NEON_STORAGE_${name}`] ?? process.env[`AWS_${name}`];
}

/**
 * Documents captured from members: signatures, and the generated loan bonds.
 *
 * Private, deliberately. A signature is handwriting tied to a name, address and
 * ID number, and a loan bond names a sum of money and three guarantors — a
 * public bucket would make every one of them enumerable. Everything here is
 * read through short-lived signed URLs.
 */
export const DOCUMENTS_BUCKET = "member-documents";

const documents = new S3Client({
  accessKeyId: storageEnv("ACCESS_KEY_ID"),
  secretAccessKey: storageEnv("SECRET_ACCESS_KEY"),
  endpoint: storageEnv("ENDPOINT_URL_S3"),
  region: storageEnv("REGION"),
  bucket: DOCUMENTS_BUCKET,
});

/** Strip a `data:image/png;base64,` prefix if the client sent one. */
function decodeBase64Png(base64: string): Buffer | null {
  const payload = base64.includes(",") ? base64.slice(base64.indexOf(",") + 1) : base64;
  if (!payload.trim()) return null;
  return Buffer.from(payload, "base64");
}

/**
 * Store a base64 PNG signature and return its object path.
 *
 * Returns the PATH, not a URL: the bucket is private, so a URL would either be
 * useless or — if made permanent — defeat the point. Readers call
 * `signedDocumentUrl`.
 *
 * Never throws. A failed upload returns null so the caller can decide: for a
 * loan application that means rejecting, for a paid registration it means
 * keeping the account and logging for reconciliation. Both are already past
 * the point where losing the work would be worse than losing the image.
 */
export async function uploadSignature(path: string, base64: string): Promise<string | null> {
  const bytes = decodeBase64Png(base64);
  if (!bytes) return null;

  try {
    await documents.write(path, bytes, { type: "image/png" });
    return path;
  } catch (error) {
    console.error(`[Documents] Signature upload failed for ${path}:`, (error as Error).message);
    return null;
  }
}

/** Store a generated document (e.g. a loan bond PDF) and return its object path. */
export async function uploadDocument(
  path: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<string | null> {
  try {
    await documents.write(path, bytes, { type: contentType });
    return path;
  } catch (error) {
    console.error(`[Documents] Upload failed for ${path}:`, (error as Error).message);
    return null;
  }
}

/**
 * A time-limited link to a stored document, for the clients.
 *
 * Minted per request and never cached — five minutes is enough to render a
 * page or download a file, and short enough that a leaked URL expires before
 * it is useful.
 */
export async function signedDocumentUrl(
  path: string,
  expiresInSeconds = 300,
): Promise<string | null> {
  try {
    // Presigning is local (no request), so a missing object still gets a URL
    // that 404s when fetched; Supabase checked existence first. Callers only
    // sign paths they stored, so that difference is moot.
    return documents.presign(path, { expiresIn: expiresInSeconds, method: "GET" });
  } catch (error) {
    console.error(`[Documents] Could not sign ${path}:`, (error as Error).message);
    return null;
  }
}

/** Read a stored document's bytes. Returns null when absent or unreadable. */
export async function downloadDocument(path: string): Promise<Uint8Array | null> {
  try {
    return await documents.file(path).bytes();
  } catch (error) {
    console.error(`[Documents] Could not read ${path}:`, (error as Error).message);
    return null;
  }
}
