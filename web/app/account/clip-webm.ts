// The capture encoder emits independent VP8 keyframes at millisecond timestamps.
const text = new TextEncoder();

function integer(value: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  let start = 0;
  while (start < 3 && bytes[start] === 0) start++;
  return bytes.subarray(start);
}

function element(id: number, ...payload: Uint8Array<ArrayBuffer>[]): Uint8Array<ArrayBuffer> {
  const size = payload.reduce((total, bytes) => total + bytes.length, 0);
  const width = Math.max(1, Math.ceil(Math.log2(size + 2) / 7));
  const encodedSize = integer(2 ** (7 * width) + size);
  const tag = integer(id);
  const element = new Uint8Array(tag.length + width + size);
  element.set(tag);
  element.set(encodedSize, tag.length + width - encodedSize.length);
  let offset = tag.length + width;
  for (const bytes of payload) {
    element.set(bytes, offset);
    offset += bytes.length;
  }
  return element;
}

function unsigned(id: number, value: number) {
  return element(id, integer(value));
}

const ebml = element(0x1a45dfa3,
  unsigned(0x4286, 1), unsigned(0x42f7, 1), unsigned(0x42f2, 4), unsigned(0x42f3, 8),
  element(0x4282, text.encode('webm')), unsigned(0x4287, 4), unsigned(0x4285, 2));
const segment = Uint8Array.of(0x18, 0x53, 0x80, 0x67, 0xff);

export function webmHeader(width: number, height: number, durationMs: number): Uint8Array<ArrayBuffer>[] {
  const duration = new Uint8Array(8);
  new DataView(duration.buffer).setFloat64(0, durationMs);
  return [
    ebml, segment,
    element(0x1549a966, unsigned(0x2ad7b1, 1_000_000), element(0x4489, duration),
      element(0x4d80, text.encode('RAFIQ')), element(0x5741, text.encode('RAFIQ'))),
    element(0x1654ae6b, element(0xae, unsigned(0xd7, 1), unsigned(0x73c5, 1), unsigned(0x83, 1),
      unsigned(0x9c, 0), element(0x86, text.encode('V_VP8')),
      element(0xe0, unsigned(0xb0, width), unsigned(0xba, height)))),
  ];
}

export function webmFrame(atMs: number, bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  return element(0x1f43b675, unsigned(0xe7, atMs), element(0xa3, Uint8Array.of(0x81, 0, 0, 0x80), bytes));
}
