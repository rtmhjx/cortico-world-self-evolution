import { Buffer } from 'node:buffer';

// IPC's default serialization and the stdio worker both use JSON. A byte
// view becomes an object in JSON, so encode only the declared blob bytes.
// Existing log:/mem: handles stay references and need no extra data.
export function encodeToolResult(result) {
  if (!Array.isArray(result?.blobs)) return result;
  const blobs = result.blobs.map(blob => {
    if (typeof blob.handle === 'string') return { handle: blob.handle, fallbackText: blob.fallbackText };
    const { bytes, mime, name, fallbackText } = blob;
    if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected API 6 blob bytes or handle');
    return { base64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'), mime, name, fallbackText };
  });
  return { ...result, blobs };
}

export function decodeToolResult(result) {
  if (!Array.isArray(result?.blobs)) return result;
  const blobs = result.blobs.map(blob => {
    if (typeof blob.handle === 'string') return blob;
    const { base64, ...meta } = blob;
    return { ...meta, bytes: Buffer.from(base64, 'base64') };
  });
  return { ...result, blobs };
}
