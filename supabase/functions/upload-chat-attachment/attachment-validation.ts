const MAX_FILE_SIZE = 10 * 1024 * 1024;

const FILE_TYPES: Record<string, {
  mime: string;
  alternateMime?: string;
  archive?: boolean;
  archiveEntry?: string;
}> = {
  jpg: { mime: 'image/jpeg' },
  jpeg: { mime: 'image/jpeg' },
  png: { mime: 'image/png' },
  webp: { mime: 'image/webp' },
  pdf: { mime: 'application/pdf' },
  docx: {
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    archiveEntry: 'word/document.xml'
  },
  xlsx: {
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    archiveEntry: 'xl/workbook.xml'
  },
  zip: { mime: 'application/zip', alternateMime: 'application/x-zip-compressed', archive: true }
};

async function readZipEntries(file: File): Promise<Set<string> | null> {
  const signature = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  if (signature[0] !== 0x50 || signature[1] !== 0x4b ||
      !((signature[2] === 0x03 && signature[3] === 0x04) ||
        (signature[2] === 0x05 && signature[3] === 0x06))) return null;

  const tailStart = Math.max(0, file.size - 65557);
  const tail = new Uint8Array(await file.slice(tailStart).arrayBuffer());
  const tailView = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let endRecord = -1;
  for (let index = tail.length - 22; index >= 0; index--) {
    if (tailView.getUint32(index, true) === 0x06054b50) {
      endRecord = index;
      break;
    }
  }
  if (endRecord < 0 || endRecord + 22 > tail.length) return null;
  if (tailView.getUint16(endRecord + 4, true) !== 0 ||
      tailView.getUint16(endRecord + 6, true) !== 0 ||
      tailView.getUint16(endRecord + 8, true) !== tailView.getUint16(endRecord + 10, true)) return null;

  const entryCount = tailView.getUint16(endRecord + 10, true);
  const directorySize = tailView.getUint32(endRecord + 12, true);
  const directoryOffset = tailView.getUint32(endRecord + 16, true);
  if (entryCount === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) return null;
  const commentLength = tailView.getUint16(endRecord + 20, true);
  if (endRecord + 22 + commentLength > tail.length ||
      directoryOffset + directorySize > tailStart + endRecord) return null;

  const directory = new Uint8Array(await file.slice(directoryOffset, directoryOffset + directorySize).arrayBuffer());
  const view = new DataView(directory.buffer, directory.byteOffset, directory.byteLength);
  const decoder = new TextDecoder();
  const entries = new Set<string>();
  let offset = 0;
  for (let entry = 0; entry < entryCount; entry++) {
    if (offset + 46 > directory.length || view.getUint32(offset, true) !== 0x02014b50) return null;
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const end = offset + 46 + nameLength + extraLength + commentLength;
    if (end > directory.length) return null;
    entries.add(decoder.decode(directory.slice(offset + 46, offset + 46 + nameLength)));
    offset = end;
  }
  return entries;
}

async function validateSignature(file: File, extension: string, type: (typeof FILE_TYPES)[string]): Promise<boolean> {
  if (type.archive || type.archiveEntry) {
    const entries = await readZipEntries(file);
    if (!entries) return false;
    if (type.archiveEntry) {
      return entries.has('[Content_Types].xml') && entries.has(type.archiveEntry);
    }
    return true;
  }

  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (extension === 'jpg' || extension === 'jpeg') {
    return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  }
  if (extension === 'png') {
    return [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
      .every((byte, index) => header[index] === byte);
  }
  if (extension === 'webp') {
    return String.fromCharCode(...header.slice(0, 4)) === 'RIFF'
      && String.fromCharCode(...header.slice(8, 12)) === 'WEBP';
  }
  if (extension === 'pdf') {
    return new TextDecoder().decode(header.slice(0, 5)) === '%PDF-';
  }
  return false;
}

export async function describeAttachment(file: File) {
  if (file.size < 1 || file.size > MAX_FILE_SIZE) {
    throw new Error('Attachments must not exceed 10 MB and cannot be empty.');
  }
  const extension = file.name.split('.').pop()?.toLowerCase() || '';
  const type = FILE_TYPES[extension];
  if (!type) throw new Error('Unsupported attachment type.');
  if (file.type && file.type !== 'application/octet-stream'
      && file.type !== type.mime && file.type !== type.alternateMime) {
    throw new Error('Attachment MIME and extension do not match.');
  }
  if (!(await validateSignature(file, extension, type))) {
    throw new Error('Attachment content and extension do not match.');
  }
  return {
    extension,
    mime: type.mime,
    name: file.name.replace(/[\\/]/g, '_').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 255) || 'attachment',
    size: file.size
  };
}
