// R2 access has exactly three read-only SDK commands and one configured bucket.
// The token is never provided to Claude, and no object contents/keys are logged.
import { S3Client, HeadObjectCommand, ListObjectsV2Command, GetObjectCommand } from '@aws-sdk/client-s3';
import { redact } from './redact.js';
import { clean } from './live-query.js';
export const R2_OPS = ['r2_head', 'r2_list', 'r2_read_text'];
const MAX_BYTES = 32768;
const MAX_KEYS = 20;
const REQUEST_TIMEOUT = 6000;
const error = (code) => ({ ok: false, error: code });
const safeType = (v) => typeof v === 'string' && /^[\w.+-]+\/[\w.+-]+(?:;\s*charset=[\w-]+)?$/i.test(v) ? v : null;
const safeKey = (v, empty) => typeof v === 'string' && (empty || v.length > 0) && v.length <= 512 && !/[\u0000-\u001f\u007f]|:\/\//u.test(v);
const metadata = (v) => ({
  sizeBytes: Number.isSafeInteger(v.ContentLength) ? v.ContentLength : null,
  contentType: safeType(v.ContentType),
  lastModified: v.LastModified instanceof Date ? v.LastModified.toISOString() : null,
});

export class R2Read {
  constructor({ cfg, createClient = (options) => new S3Client(options) }) { Object.assign(this, { cfg, createClient }); }
  get configured() {
    const c = this.cfg;
    return c.r2ReadEnabled === true && /^[a-f0-9]{32}$/i.test(c.r2Account ?? '')
      && /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(c.r2Bucket ?? '')
      && Boolean(c.r2AccessKey && c.r2SecretKey);
  }
  #client() {
    return this.createClient({ region: 'auto', endpoint: `https://${this.cfg.r2Account}.r2.cloudflarestorage.com`,
      forcePathStyle: true, maxAttempts: 1, credentials: { accessKeyId: this.cfg.r2AccessKey, secretAccessKey: this.cfg.r2SecretKey } });
  }

  /**
   * The bytes of one object named by a stored attachment, never by the model:
   * HEAD then GET, the configured bucket only, at most `limit(contentType)` bytes.
   */
  async attachment(key, { allowed, limit }) {
    if (!allowed()) return error('r2_revoked');
    if (!this.configured) return error('r2_not_configured');
    if (!safeKey(key, false) || key.startsWith('/') || key.includes('\\') || key.split('/').some((p) => p === '.' || p === '..')) return error('r2_invalid_key');
    const client = this.#client();
    const params = { Bucket: this.cfg.r2Bucket, Key: key };
    const send = async (command) => {
      if (!allowed()) throw new Error('revoked');
      return client.send(command, { abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT) });
    };
    try {
      const meta = metadata(await send(new HeadObjectCommand(params)));
      const max = limit(meta.contentType);
      if (meta.sizeBytes === null || meta.sizeBytes > max) return error('r2_too_large');
      const get = await send(new GetObjectCommand({ ...params, Range: `bytes=0-${max - 1}` }));
      const bytes = await this.#body(get.Body, max, allowed);
      return { ok: true, bytes, contentType: meta.contentType };
    } catch (e) {
      return error(this.#code(e, allowed));
    } finally { client.destroy(); }
  }

  async #body(body, max, allowed) {
    const chunks = []; let length = 0;
    for await (const chunk of body ?? []) {
      length += chunk.length;
      if (!allowed() || length > max) { body.destroy?.(); throw new Error(length > max ? 'too_large' : 'revoked'); }
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  #code(e, allowed) {
    if (!allowed()) return 'r2_revoked';
    if (e?.message === 'too_large') return 'r2_too_large';
    return e?.$metadata?.httpStatusCode === 404 ? 'r2_not_found' : e?.$metadata?.httpStatusCode === 403 ? 'r2_access_denied' : 'r2_read_failed';
  }

  async query(q, { allowed }) {
    if (!allowed()) return error('r2_revoked');
    if (!this.configured) return error('r2_not_configured');
    if (!q || !R2_OPS.includes(q.op) || !safeKey(q.field ?? '', q.op === 'r2_list')
      || ['collection', 'filter', 'projection', 'sort', 'pipeline'].some(k => q[k])) return error('r2_invalid_query');
    const client = this.#client();
    const params = { Bucket: this.cfg.r2Bucket };
    const send = async (command) => {
      if (!allowed()) throw new Error('revoked');
      return client.send(command, { abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT) });
    };
    try {
      if (q.op === 'r2_list') {
        const v = await send(new ListObjectsV2Command({ ...params, Prefix: q.field ?? '', MaxKeys: Math.min(MAX_KEYS, Math.max(1, Number.isInteger(q.limit) ? q.limit : 5)) }));
        return { op: q.op, ok: true, rows: (v.Contents ?? []).slice(0,MAX_KEYS).map(x => ({
          key: redact(String(x.Key ?? '').slice(0,512)), sizeBytes: Number.isSafeInteger(x.Size) ? x.Size : null,
          lastModified: x.LastModified instanceof Date ? x.LastModified.toISOString() : null,
        })), truncated: v.IsTruncated === true };
      }
      const key = q.field;
      const v = await send(new HeadObjectCommand({ ...params, Key: key }));
      const meta = metadata(v);
      if (q.op === 'r2_head') return { op: q.op, ok: true, rows: [{ exists: true, ...meta }] };
      // Only short text or JSON is returned. Images, PDFs and large/binary data
      // are not sent to the text-only language model.
      if (meta.sizeBytes === null || meta.sizeBytes > MAX_BYTES || !/^(text\/plain|application\/json)(;|$)/i.test(meta.contentType ?? '')) {
        return { op: q.op, ok: true, rows: [{ ...meta, contentShown: false }] };
      }
      const get = await send(new GetObjectCommand({ ...params, Key: key, Range: `bytes=0-${MAX_BYTES - 1}` }));
      const chunks = []; let length = 0;
      for await (const chunk of get.Body ?? []) {
        if (!allowed()) { get.Body?.destroy?.(); return error('r2_revoked'); }
        length += chunk.length; if (length > MAX_BYTES) { get.Body?.destroy?.(); return error('r2_too_large'); }
        chunks.push(Buffer.from(chunk));
      }
      let text = Buffer.concat(chunks).toString('utf8');
      let data;
      if (/^application\/json/i.test(meta.contentType ?? '')) {
        try { data = clean(JSON.parse(text)); } catch { data = '[invalid JSON]'; }
      } else { data = redact(text).slice(0,2000); }
      return { op: q.op, ok: true, rows: [{ ...meta, contentShown: true, data }] };
    } catch (e) {
      // No raw provider error message: it can include credentials or object paths.
      return error(this.#code(e, allowed));
    } finally { client.destroy(); }
  }
}
