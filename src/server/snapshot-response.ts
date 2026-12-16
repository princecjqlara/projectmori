import { createHash } from "node:crypto";

// Keep the existing JSON contract, including older clients. Large snapshots
// must use an actual stream instead of a buffered function response.
export function snapshotResponse(value: unknown, request: Request) {
  const bytes = Buffer.from(JSON.stringify(value));
  const tag = '"' + createHash("sha256").update(bytes).digest("base64url") + '"';
  const headers = { "Content-Type": "application/json", "Cache-Control": "private, no-store", ETag: tag };
  if (request.headers.get("if-none-match")?.replace(/^W\//, "") === tag)
    return new Response(null, { status: 304, headers });
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = bytes.subarray(offset, offset + 64 * 1024);
      controller.enqueue(chunk);
      offset += chunk.length;
      if (offset === bytes.length) controller.close();
    },
  });
  return new Response(stream, { headers });
}
