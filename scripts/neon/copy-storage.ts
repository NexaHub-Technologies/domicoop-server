/**
 * Copy every object in a Supabase Storage bucket into a Neon Object Storage
 * bucket, keeping keys and content types. Objects already present with the
 * same size are skipped, so it is safe to re-run.
 *
 *   SUPABASE_URL=https://<ref>.supabase.co \
 *   SUPABASE_SERVICE_ROLE_KEY=... \
 *   AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... \
 *   AWS_ENDPOINT_URL_S3=... AWS_REGION=... \
 *   bun scripts/neon/copy-storage.ts [bucket]        # default: member-documents
 *
 * The AWS_* values are the target Neon branch's (`neon env pull`). Copy into
 * the parent branch before creating children: branches inherit its objects.
 */

import { S3Client } from "bun";

const bucket = process.argv[2] ?? "member-documents";
const supabaseUrl = process.env.SUPABASE_URL ?? process.env.EXPO_PUBLIC_SUPABASE_URL;
const serviceKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.EXPO_SUPABASE_SERVICE_ROLE_KEY;
if (!supabaseUrl || !serviceKey) throw new Error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");

const s3 = new S3Client({
  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  endpoint: process.env.AWS_ENDPOINT_URL_S3,
  region: process.env.AWS_REGION,
  bucket,
});

const headers = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };

interface Entry {
  name: string;
  id: string | null;
  metadata: { mimetype?: string; size?: number } | null;
}

/** Walk the bucket. Supabase lists one folder level at a time; folders have id null. */
async function* list(prefix = ""): AsyncGenerator<{ key: string; type: string; size: number }> {
  for (let offset = 0; ; offset += 100) {
    const res = await fetch(`${supabaseUrl}/storage/v1/object/list/${bucket}`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ prefix, limit: 100, offset, sortBy: { column: "name", order: "asc" } }),
    });
    if (!res.ok) throw new Error(`list ${prefix}: HTTP ${res.status} ${await res.text()}`);
    const entries = (await res.json()) as Entry[];
    for (const e of entries) {
      const key = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.id === null) yield* list(key);
      else
        yield {
          key,
          type: e.metadata?.mimetype ?? "application/octet-stream",
          size: e.metadata?.size ?? -1,
        };
    }
    if (entries.length < 100) return;
  }
}

let copied = 0;
let skipped = 0;
for await (const { key, type, size } of list()) {
  const target = s3.file(key);
  if (size >= 0 && (await target.exists()) && (await target.size) === size) {
    skipped++;
    continue;
  }
  const res = await fetch(
    `${supabaseUrl}/storage/v1/object/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`,
    { headers },
  );
  if (!res.ok) throw new Error(`download ${key}: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  await target.write(bytes, { type });
  console.log(`copied ${key} (${bytes.length} bytes, ${type})`);
  copied++;
}
console.log(`Done: ${copied} copied, ${skipped} already present.`);
