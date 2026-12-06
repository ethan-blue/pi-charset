const FRAME_LIMIT = 32 * 1024 * 1024;
const HEADER_LIMIT = 8192;
const isHeader = (buf: Buffer) => /^content-(?:length|type):/i.test(buf.toString("latin1", 0, 15));

export class HeaderError extends Error {}

/** Decode complete messages before dispatch. Each byte is scanned once and copied amortized O(1) times. */
export async function* readFrames(
  chunks: AsyncIterable<Buffer> | Iterable<Buffer>,
  frameLimit = FRAME_LIMIT,
): AsyncGenerator<{ raw: string; framed: boolean }> {
  let scratch: Buffer = Buffer.alloc(0);
  let used = 0;
  let headerBytes = 0;
  let declared: number | undefined;
  let bodyLength: number | undefined;

  function take(part: Buffer, complete: boolean, limit: number): Buffer {
    const size = used + part.length;
    if (size > limit) throw new Error("MCP frame or header exceeds the byte limit.");
    if (used === 0 && complete) return part;
    if (size > scratch.length) {
      const grown = Buffer.allocUnsafe(Math.min(limit, Math.max(size, 256, scratch.length * 2)));
      scratch.copy(grown, 0, 0, used);
      scratch = grown;
    }
    part.copy(scratch, used);
    used = complete ? 0 : size;
    return scratch.subarray(0, size);
  }

  for await (const chunk of chunks) {
    let pos = 0;
    while (pos < chunk.length) {
      if (bodyLength !== undefined) {
        const end = Math.min(pos + bodyLength - used, chunk.length);
        const complete = used + end - pos === bodyLength;
        const body = take(chunk.subarray(pos, end), complete, bodyLength);
        pos = end;
        if (complete) {
          bodyLength = undefined;
          yield { raw: body.toString("utf8"), framed: true };
        }
        continue;
      }

      const lf = chunk.indexOf(10, pos);
      const end = lf === -1 ? chunk.length : lf;
      if (headerBytes && headerBytes + used + end - pos + 1 > HEADER_LIMIT) {
        throw new HeaderError("MCP headers exceed the byte limit.");
      }
      const line = take(chunk.subarray(pos, end), lf !== -1, Math.max(HEADER_LIMIT, frameLimit));
      pos = end + 1;
      if (headerBytes || isHeader(line)) {
        if (headerBytes + line.length + 1 > HEADER_LIMIT) throw new HeaderError("MCP headers exceed the byte limit.");
        if (lf === -1) continue;
        headerBytes += line.length + 1;
        const header = line.toString("latin1").replace(/\r$/, "");
        if (header === "") {
          if (declared === undefined) throw new HeaderError("Missing Content-Length header.");
          bodyLength = declared || undefined;
          if (declared === 0) yield { raw: "", framed: true };
          headerBytes = 0;
          declared = undefined;
        } else if (/^content-length:/i.test(header)) {
          const digits = /^content-length:[ \t]*(\d+)[ \t]*$/i.exec(header)?.[1];
          const length = Number(digits);
          if (declared !== undefined || !Number.isSafeInteger(length) || length > frameLimit) {
            throw new HeaderError("Invalid or conflicting Content-Length header.");
          }
          declared = length;
        }
      } else if (line.length > frameLimit) {
        throw new Error("MCP frame exceeds the byte limit.");
      } else if (lf !== -1) {
        const raw = line.toString("utf8").trim();
        if (raw) yield { raw, framed: false };
      }
    }
    if (used === 0 && scratch.length > 64 * 1024) scratch = Buffer.alloc(0);
  }
  const remaining = scratch.subarray(0, used);
  if (bodyLength !== undefined || headerBytes || isHeader(remaining)) throw new HeaderError("Incomplete framed MCP message.");
  const raw = remaining.toString("utf8").trim();
  if (raw) yield { raw, framed: false };
}
