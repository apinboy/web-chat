function isSafeSegment(segment) {
  return Boolean(segment) &&
    segment !== '.' &&
    segment !== '..' &&
    !/[\\/\u0000-\u001f\u007f]/.test(segment);
}

export function isGroupObjectPath(path, roomId) {
  if (typeof path !== 'string' || !path.startsWith(`${roomId}/`)) return false;
  return path.split('/').every(isSafeSegment);
}

export async function listGroupObjects(storage, roomId, pageSize = 1000) {
  const paths = new Set();
  const visit = async folder => {
    for (let offset = 0; ; offset += pageSize) {
      const { data, error } = await storage.from('chat-attachments').list(folder, {
        limit: pageSize,
        offset,
        sortBy: { column: 'name', order: 'asc' }
      });
      if (error) throw new Error(`Storage listing failed for group ${roomId}: ${error.message}`);
      if (!Array.isArray(data)) throw new Error(`Storage listing returned invalid data for group ${roomId}.`);

      for (const entry of data) {
        if (!entry || !isSafeSegment(entry.name)) {
          throw new Error(`Storage listing returned an invalid path for group ${roomId}.`);
        }
        const path = `${folder}/${entry.name}`;
        if (!isGroupObjectPath(path, roomId)) {
          throw new Error(`Storage listing returned a path outside group ${roomId}.`);
        }
        if (entry.id == null && entry.metadata == null) await visit(path);
        else paths.add(path);
      }
      if (data.length < pageSize) break;
    }
  };

  if (!isSafeSegment(roomId)) throw new Error('Invalid group folder.');
  await visit(roomId);
  return [...paths].sort();
}

export async function removeGroupObjects(storage, roomId, paths, {
  batchSize = 100,
  beforeBatch = async () => {}
} = {}) {
  for (let offset = 0; offset < paths.length; offset += batchSize) {
    await beforeBatch();
    const batch = paths.slice(offset, offset + batchSize);
    if (batch.some(path => !isGroupObjectPath(path, roomId))) {
      throw new Error(`Refusing to remove an object outside group ${roomId}.`);
    }
    const { error } = await storage.from('chat-attachments').remove(batch);
    if (error) throw new Error(`Storage removal failed for group ${roomId}: ${error.message}`);
  }
}

export async function drainGroupStorage({
  storage,
  roomId,
  listDatabasePaths,
  beforeBatch,
  batchSize = 100,
  maxPasses = 5
}) {
  for (let pass = 0; pass < maxPasses; pass++) {
    const storagePaths = await listGroupObjects(storage, roomId);
    const databasePaths = await listDatabasePaths();
    const allPaths = [...new Set([...storagePaths, ...databasePaths])].sort();
    await removeGroupObjects(storage, roomId, allPaths, { batchSize, beforeBatch });
    const remaining = await listGroupObjects(storage, roomId);
    if (!remaining.length) return;
  }

  const remaining = await listGroupObjects(storage, roomId);
  if (remaining.length) {
    throw new Error(`Storage still contains ${remaining.length} objects for group ${roomId}.`);
  }
}
