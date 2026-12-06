import { expect, it } from "vitest";
import { readFrames } from "../src/mcp/framing";

async function collect(chunks: Buffer[], limit?: number) {
  const frames = [];
  for await (const frame of readFrames(chunks, limit)) frames.push(frame);
  return frames;
}

it("delivers identical frames across every single split, byte-sized chunks and coalesced writes", async () => {
  const body = JSON.stringify({ text: "𠮷\r\n中文" });
  const length = "Content-Length: " + Buffer.byteLength(body);
  const type = "Content-Type: application/json";
  for (const eol of ["\n", "\r\n"]) {
    for (const headers of [[type, length], [length, type], [length]]) {
      const framed = headers.join(eol) + eol + eol + body;
      const input = Buffer.from("\n" + body + "\r\n" + framed + framed + body);
      const expected = [false, true, true, false].map(framed => ({ raw: body, framed }));
      expect(await collect(Array.from(input, n => Buffer.from([n])))).toEqual(expected);
      for (let split = 0; split <= input.length; split++) {
        expect(await collect([input.subarray(0, split), input.subarray(split)])).toEqual(expected);
      }
    }
  }
});

it("checks frame limits in bytes and refuses incomplete or inconsistent framing", async () => {
  const raw = JSON.stringify("漢");
  const size = Buffer.byteLength(raw);
  expect(await collect([Buffer.from(raw + "\n")], size)).toEqual([{ raw, framed: false }]);
  await expect(collect([Buffer.from(raw), Buffer.from("\n")], size - 1)).rejects.toThrow(/limit/);
  for (const header of ["Content-Length: -1", "Content-Length: 3x", "Content-Length: 2\nContent-Length: 3",
    "Content-Length: 1025", "Content-Type: application/json"]) {
    await expect(collect([Buffer.from(header + "\n\n")], 1024)).rejects.toThrow(/Content-Length/);
  }
  for (const input of ["Content-Length: 21", "Content-Length: 21\r\n\r\n{}", "Content-Type: json\n"]) {
    await expect(collect([Buffer.from(input)])).rejects.toThrow(/Incomplete/);
  }
  await expect(collect([Buffer.from("Content-Type: " + "x".repeat(8192))])).rejects.toThrow(/limit/);
});
