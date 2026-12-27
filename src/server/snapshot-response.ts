import { createHash } from "node:crypto";

// Keep the existing JSON contract, including older clients. Large snapshots
// must use an actual stream instead of a buffered function response.
export function snapshotResponse(value: unknown, request: Request, revision?: string) {
  const bytes = revision ? null : Buffer.from(JSON.stringify(value));
  const tag = revision ?? ('"' + createHash("sha256").update(bytes!).digest("base64url") + '"');
  const headers = { "Content-Type": "application/json", "Cache-Control": "private, no-store", ETag: tag };
  if (request.headers.get("if-none-match")?.replace(/^W\//, "") === tag)
    return new Response(null, { status: 304, headers });
  const content = bytes ?? Buffer.from(JSON.stringify(value));
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = content.subarray(offset, offset + 64 * 1024);
      controller.enqueue(chunk);
      offset += chunk.length;
      if (offset === content.length) controller.close();
    },
  });
  return new Response(stream, { headers });
}
