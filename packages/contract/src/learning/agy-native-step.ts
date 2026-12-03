type ProtoField = {
  number: number;
  wireType: number;
  value: number | Uint8Array;
};

const protoFields = (value: Uint8Array | null): ProtoField[] => {
  if (!value) return [];
  const bytes = value;
  const fields: ProtoField[] = [];
  let offset = 0;
  const varint = (): number => {
    let result = 0;
    let shift = 0;
    for (let count = 0; count < 10 && offset < bytes.length; count += 1) {
      const byte = bytes[offset++]!;
      result += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7;
    }
    throw new Error("Invalid protobuf varint");
  };
  while (offset < bytes.length) {
    const key = varint();
    const number = Math.floor(key / 8);
    const wireType = key % 8;
    if (number < 1) throw new Error("Invalid protobuf field number");
    if (wireType === 0) fields.push({ number, wireType, value: varint() });
    else if (wireType === 1 || wireType === 5) {
      const width = wireType === 1 ? 8 : 4;
      if (offset + width > bytes.length)
        throw new Error("Truncated protobuf field");
      fields.push({
        number,
        wireType,
        value: bytes.subarray(offset, offset + width),
      });
      offset += width;
    } else if (wireType === 2) {
      const length = varint();
      if (offset + length > bytes.length)
        throw new Error("Truncated protobuf bytes");
      fields.push({
        number,
        wireType,
        value: bytes.subarray(offset, offset + length),
      });
      offset += length;
    } else throw new Error(`Unsupported protobuf wire type ${wireType}`);
  }
  return fields;
};

const protoBytes = (
  fields: ProtoField[],
  number: number,
): Uint8Array | null => {
  const field = fields.find(
    (item) => item.number === number && item.wireType === 2,
  );
  return field && typeof field.value !== "number" ? field.value : null;
};

const protoText = (fields: ProtoField[], number: number): string => {
  const bytes = protoBytes(fields, number);
  return bytes ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes) : "";
};

const protoNumber = (fields: ProtoField[], number: number): number | null => {
  const field = fields.find(
    (item) => item.number === number && item.wireType === 0,
  );
  return field && typeof field.value === "number" ? field.value : null;
};

/** AGY's SQLite payload, shared by live witnessing and the archive projection. */
export function decodeAgyNativeStep(stepType: number, payload: Uint8Array | null, metadata: Uint8Array | null) {
  const turnId = protoText(protoFields(metadata), 12) || null
  const outer = protoFields(payload)
  const text = stepType === 14 ? protoText(protoFields(protoBytes(outer, 19)), 2)
    : stepType === 15 ? protoText(protoFields(protoBytes(outer, 20)), 1) : ''
  return { turnId, text }
}

export function agyNativeTimestamp(metadata: Uint8Array | null) {
  const fields = protoFields(protoBytes(protoFields(metadata), 1))
  const seconds = protoNumber(fields, 1)
  const nanos = protoNumber(fields, 2) ?? 0
  return seconds === null ? null : new Date(seconds * 1000 + nanos / 1_000_000).toISOString()
}
