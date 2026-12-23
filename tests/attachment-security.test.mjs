import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const validationSource = await readFile(new URL('../js/attachment-validation.js', import.meta.url), 'utf8');
const validationUrl = `data:text/javascript;base64,${Buffer.from(validationSource).toString('base64')}`;
const chatSource = (await readFile(new URL('../js/chat.js', import.meta.url), 'utf8'))
  .replace("import { db } from './supabase.js';", 'const db = globalThis.__attachmentTestDb;')
  .replace(
    "import { describeAttachment, isExpectedPath, safeAttachmentName } from './attachment-validation.js';",
    `import { describeAttachment, isExpectedPath, safeAttachmentName } from '${validationUrl}';`
  );
const chatUrl = `data:text/javascript;base64,${Buffer.from(chatSource).toString('base64')}`;
const calls = { uploads: [], removals: [], inserts: [], signedUrls: [] };
let insertResult;
let verifyResult;
let verifyError;

const database = {
  functions: {
    async invoke(name, { body }) {
      assert.equal(name, 'upload-chat-attachment');
      const roomId = body.get('room_id');
      const objectId = body.get('object_id');
      const file = body.get('file');
      const path = `${roomId}/${uuid(2)}/${objectId}.${file.name.split('.').pop()}`;
      calls.uploads.push({ path, file });
      const details = await validation.describeAttachment(file);
      return {
        data: { path, name: details.name, mime: details.mime, size: details.size },
        error: null
      };
    }
  },
  storage: {
    from(bucket) {
      assert.equal(bucket, 'chat-attachments');
      return {
        async upload(path, file, options) {
          calls.uploads.push({ path, file, options });
          return { error: null };
        },
        async remove(paths) {
          calls.removals.push(paths);
          return { error: null };
        },
        async createSignedUrl(path, expiresIn, options) {
          calls.signedUrls.push({ path, expiresIn, options });
          return { data: { signedUrl: 'https://storage.invalid/signed' }, error: null };
        }
      };
    }
  },
  from(table) {
    assert.equal(table, 'messages');
    return {
      async insert(row) {
        calls.inserts.push(row);
        return insertResult;
      },
      select() { return this; },
      eq(column, value) {
        assert.equal(column, 'id');
        this.id = value;
        return this;
      },
      async maybeSingle() {
        assert.equal(this.id, calls.inserts.at(-1).id);
        const data = typeof verifyResult === 'function' ? verifyResult(calls.inserts.at(-1)) : verifyResult;
        return { data, error: verifyError };
      }
    };
  }
};
globalThis.__attachmentTestDb = database;
const validation = await import(validationUrl);
const { sendMessage, getAttachmentUrl } = await import(chatUrl);

function file(name, bytes, type = '') {
  const contents = Array.isArray(bytes) ? new Uint8Array(bytes) : bytes;
  return new File([contents], name, { type });
}

function uuid(index) {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function zip(entries) {
  const encoder = new TextEncoder();
  const local = [];
  const central = [];
  let offset = 0;
  for (const name of entries) {
    const nameBytes = encoder.encode(name);
    const header = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(26, nameBytes.length, true);
    header.set(nameBytes, 30);
    local.push(header);

    const record = new Uint8Array(46 + nameBytes.length);
    const recordView = new DataView(record.buffer);
    recordView.setUint32(0, 0x02014b50, true);
    recordView.setUint16(28, nameBytes.length, true);
    recordView.setUint32(42, offset, true);
    record.set(nameBytes, 46);
    central.push(record);
    offset += header.length;
  }

  const directorySize = central.reduce((size, entry) => size + entry.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, directorySize, true);
  endView.setUint32(16, offset, true);
  return new Blob([...local, ...central, end]);
}

function resetDatabase() {
  calls.uploads.length = 0;
  calls.removals.length = 0;
  calls.inserts.length = 0;
  calls.signedUrls.length = 0;
  insertResult = { error: null };
  verifyResult = null;
  verifyError = null;
}

test('accepts the supported file signatures and rejects spoofed or oversized files', async () => {
  const accepted = [
    file('photo.jpg', [0xff, 0xd8, 0xff]),
    file('photo.jpeg', [0xff, 0xd8, 0xff]),
    file('photo.png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    file('photo.webp', [...new TextEncoder().encode('RIFF'), 0, 0, 0, 0, ...new TextEncoder().encode('WEBP')]),
    file('document.pdf', '%PDF-1.7'),
    Object.assign(await zip(['[Content_Types].xml', 'word/document.xml']), { name: 'document.docx' }),
    Object.assign(await zip(['[Content_Types].xml', 'xl/workbook.xml']), { name: 'workbook.xlsx' }),
    Object.assign(await zip(['archive.txt']), { name: 'archive.zip' })
  ];
  for (const item of accepted) assert.equal((await validation.describeAttachment(item)).name, item.name);

  await assert.rejects(validation.describeAttachment(file('fake.jpg', '%PDF-1.7')), /內容與副檔名不符/);
  await assert.rejects(validation.describeAttachment(file('fake.jpg', [0xff, 0xd8, 0xff], 'application/pdf')), /類型與副檔名不符/);
  await assert.rejects(validation.describeAttachment(Object.assign(new Blob([new Uint8Array(10 * 1024 * 1024 + 1)]), {
    name: 'large.jpg'
  })), /不超過 10 MB/);
  await assert.rejects(validation.describeAttachment(Object.assign(await zip(['[Content_Types].xml']), {
    name: 'invalid.docx'
  })), /內容與副檔名不符/);
});

test('accepts only UUID object paths owned by the expected room and user', () => {
  const room = uuid(1);
  const user = uuid(2);
  const object = uuid(3);
  assert.equal(validation.isExpectedPath(`${room}/${user}/${object}.jpg`, room, user), true);
  assert.equal(validation.isExpectedPath(`${room}/${user}/../${object}.jpg`, room, user), false);
  assert.equal(validation.isExpectedPath(`${room}/${uuid(4)}/${object}.jpg`, room, user), false);
});

test('does not remove an attachment when message insert outcome is ambiguous', async () => {
  resetDatabase();
  insertResult = { error: { message: 'connection lost' } };
  verifyError = { message: 'verification query failed' };
  const account = { id: uuid(2), email: 'person@example.test', user_metadata: {} };
  const attachment = file('document.pdf', '%PDF-1.7', 'application/pdf');

  await assert.rejects(sendMessage(uuid(1), account, '', attachment), /保留附件/);
  assert.equal(calls.uploads.length, 1);
  assert.equal(calls.removals.length, 0);
  assert.match(calls.inserts[0].id, /^[0-9a-f-]{36}$/i);
});

test('keeps a committed attachment after a lost insert response', async () => {
  resetDatabase();
  insertResult = { error: { message: 'connection lost' } };
  verifyResult = row => ({ id: row.id, attachment_path: row.attachment_path });
  const account = { id: uuid(2), email: 'person@example.test', user_metadata: {} };
  const attachment = file('document.pdf', '%PDF-1.7', 'application/pdf');

  await sendMessage(uuid(1), account, '', attachment);
  assert.equal(calls.removals.length, 0);
  assert.match(calls.inserts[0].id, /^[0-9a-f-]{36}$/i);
  assert.equal(calls.inserts[0].attachment_path, calls.uploads[0].path);
});

test('retains the upload when a transient insert failure cannot be proven rejected', async () => {
  resetDatabase();
  insertResult = { error: { message: 'connection lost' } };
  const account = { id: uuid(2), email: 'person@example.test', user_metadata: {} };
  const attachment = file('document.pdf', '%PDF-1.7', 'application/pdf');

  await assert.rejects(sendMessage(uuid(1), account, '', attachment), /結果不確定/);
  assert.equal(calls.removals.length, 0);
});

test('cleans up only after a successful verification finds no committed message', async () => {
  resetDatabase();
  insertResult = { error: { message: 'insert rejected', status: 400 } };
  const account = { id: uuid(2), email: 'person@example.test', user_metadata: {} };
  const attachment = file('document.pdf', '%PDF-1.7', 'application/pdf');

  await assert.rejects(sendMessage(uuid(1), account, '', attachment), error => error.message.includes('insert rejected'));
  assert.deepEqual(calls.removals, [[calls.uploads[0].path]]);
});

test('creates 60-second signed URLs only for validated attachment paths', async () => {
  resetDatabase();
  const message = {
    room_id: uuid(1),
    user_id: uuid(2),
    attachment_path: `${uuid(1)}/${uuid(2)}/${uuid(3)}.pdf`,
    attachment_name: 'report.pdf'
  };
  assert.equal(await getAttachmentUrl(message, true), 'https://storage.invalid/signed');
  assert.equal(calls.signedUrls[0].expiresIn, 60);
  assert.deepEqual(calls.signedUrls[0].options, { download: 'report.pdf' });
  await assert.rejects(getAttachmentUrl({ ...message, attachment_path: '../other.pdf' }), /路徑無效/);
});

test('database policies constrain reads and message references to owner and posted objects', async () => {
  const migration = await readFile(new URL('../migrations/add_attachments.sql', import.meta.url), 'utf8');
  const schema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
  for (const sql of [migration, schema]) {
    assert.match(sql, /security definer/i);
    assert.match(sql, /set search_path = pg_catalog, public, storage/i);
    assert.match(sql, /chat_attachment_is_owned/);
    assert.match(sql, /chat_attachment_is_readable/);
    assert.match(sql, /chat_attachment_is_referenced/);
    assert.match(sql, /revoke all on function public\.chat_attachment_/);
    assert.match(sql, /grant execute on function public\.chat_attachment_/);
    assert.match(sql, /char_length\(trim\(content\)\) > 0 or attachment_path is not null/);
  }
  assert.match(schema, /sender_name text not null check\(char_length\(sender_name\) between 1 and 100\)/);
  assert.match(migration, /create policy "authenticated can read own or messaged attachments"/);
  assert.match(migration, /public\.chat_attachment_is_readable\(name\)/);
  assert.doesNotMatch(migration, /exists \(select 1 from public\.messages where attachment_path = storage\.objects\.name\)/);
  assert.match(migration, /public\.chat_attachment_is_owned\(attachment_path, room_id, attachment_mime\)/);
  assert.doesNotMatch(migration, /for insert to authenticated[\s\S]*exists \([\s\S]*storage\.objects/im);
  assert.match(migration, /drop policy if exists "users can upload own chat attachments"/);
  assert.doesNotMatch(migration, /create policy "users can upload own chat attachments"/);
  assert.match(migration, /and not public\.chat_attachment_is_referenced\(name\)/);
  const edgeFunction = await readFile(new URL('../supabase/functions/upload-chat-attachment/index.ts', import.meta.url), 'utf8');
  assert.match(edgeFunction, /describeAttachment\(file\)/);
  assert.match(edgeFunction, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.match(edgeFunction, /getUser\(token\)/);
  assert.match(edgeFunction, /metadata:\s*\{/);
  assert.match(edgeFunction, /uploader_id:\s*authData\.user\.id/);
  assert.match(edgeFunction, /room_id:\s*room\.id/);
  assert.match(edgeFunction, /contentType:\s*details\.mime/);
  assert.match(edgeFunction, /new File\(\[file\], details\.name,[\s\S]*type:\s*details\.mime/);
  assert.doesNotMatch(edgeFunction, /uploader_id:\s*(roomId|objectId|form\.get)/);
  assert.doesNotMatch(edgeFunction, /upsert:\s*true/);

  const app = await readFile(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(app, /async function setFreshImageUrl\(image, message, retries = 1\)/);
  assert.match(app, /setFreshImageUrl\(image, message, retries - 1\)/);
  assert.match(app, /const response = await fetch\(url\)/);
  assert.match(app, /if \(!response\.ok\) throw new Error/);
});

test('RLS helpers isolate cross-table checks and DELETE blocks referenced objects', async () => {
  const migration = await readFile(new URL('../migrations/add_attachments.sql', import.meta.url), 'utf8');
  const schema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
  for (const sql of [migration, schema]) {
    assert.match(sql, /security definer/i);
    assert.match(sql, /set search_path = pg_catalog, public, storage/i);
    assert.match(sql, /from storage\.objects object[\s\S]*object\.user_metadata->>'uploader_id'/i);
    assert.match(sql, /object\.user_metadata->>'room_id'/i);
    assert.match(sql, /object\.metadata->>'mimetype'/i);
    assert.match(sql, /chat_attachment_is_owned\(attachment_path, room_id, attachment_mime\)/);
    assert.match(sql, /chat_attachment_is_readable\(name\)/);
  }

  assert.match(migration, /create or replace function public\.chat_attachment_is_referenced/);
  assert.match(migration, /and not public\.chat_attachment_is_referenced\(name\)/);
  assert.match(migration, /alter function public\.chat_attachment_is_owned\(text, uuid, text\) owner to postgres/);
  assert.match(migration, /alter function public\.chat_attachment_is_readable\(text\) owner to postgres/);
  assert.match(migration, /alter function public\.chat_attachment_is_referenced\(text\) owner to postgres/);
  assert.match(migration, /user_metadata->>'uploader_id' = \(select auth\.uid\(\)::text\)/);
  assert.doesNotMatch(migration, /create policy "signed in can send messages"[\s\S]*from storage\.objects/is);
  assert.doesNotMatch(migration, /create policy "authenticated can read own or messaged attachments"[\s\S]*from public\.messages/is);

  assert.match(migration, /revoke all on function public\.chat_attachment_is_owned\(text, uuid, text\) from public, anon/);
  assert.match(migration, /grant execute on function public\.chat_attachment_is_owned\(text, uuid, text\) to authenticated/);
});

test('Edge upload function uses server-only identity metadata and locally deployable validation', async () => {
  const edgeFunction = await readFile(new URL('../supabase/functions/upload-chat-attachment/index.ts', import.meta.url), 'utf8');
  const edgeValidation = await readFile(
    new URL('../supabase/functions/upload-chat-attachment/attachment-validation.ts', import.meta.url),
    'utf8'
  );

  assert.match(edgeFunction, /from '\.\/attachment-validation\.ts'/);
  assert.match(edgeFunction, /getUser\(token\)/);
  assert.match(edgeFunction, /uploader_id:\s*authData\.user\.id/);
  assert.match(edgeFunction, /room_id:\s*room\.id/);
  assert.match(edgeFunction, /contentType:\s*details\.mime/);
  assert.doesNotMatch(edgeFunction, /uploader_id:\s*form\.get|room_id:\s*roomId|mimetype:\s*file\.type/);
  assert.match(edgeValidation, /MAX_FILE_SIZE = 10 \* 1024 \* 1024/);
  assert.match(edgeValidation, /validateSignature/);
});
