import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { GridFSBucket } from 'mongodb';
import {
  COLLECTIONS,
  GRIDFS_BUCKETS,
  ListDocumentsResponse,
  ListSpacesResponse,
  newId,
  type DocumentDoc,
  type JobDoc,
  type SpaceDoc
} from '@lumina/contract';
import { db } from './db.js';

const iso = (d: unknown) => new Date(d as string | Date).toISOString();

let uploads: GridFSBucket | null = null;

/**
 * One bucket per process. A fresh GridFSBucket re-checks its indexes on its first write,
 * which is two extra round trips to Atlas inside the 300 ms upload budget.
 */
export async function bucket(): Promise<GridFSBucket> {
  uploads ??= new GridFSBucket(await db(), { bucketName: GRIDFS_BUCKETS.uploads });
  return uploads;
}

export async function createSpace(userId: string, name: string): Promise<{ spaceId: string; name: string }> {
  const spaceId = newId('spc');
  await (await db()).collection<SpaceDoc>(COLLECTIONS.spaces).insertOne({ _id: spaceId, userId, name, createdAt: new Date() });
  return { spaceId, name };
}

export async function listSpaces(userId: string): Promise<ListSpacesResponse> {
  const rows = await (await db()).collection<SpaceDoc>(COLLECTIONS.spaces).find({ userId }).sort({ createdAt: -1 }).toArray();
  return ListSpacesResponse.parse({
    spaces: rows.map((s) => ({ spaceId: s._id, name: s.name, createdAt: iso(s.createdAt) }))
  });
}

/** Only the owner's Spaces exist, as far as anyone else can tell. */
export async function findSpace(userId: string, spaceId: string): Promise<SpaceDoc | null> {
  return (await db()).collection<SpaceDoc>(COLLECTIONS.spaces).findOne({ _id: spaceId, userId });
}

/** Which kind of parse a file gets, from its MIME type or, failing that, its extension. */
export function kindOf(mimeType: string, filename: string): 'pdf' | 'markdown' | 'text' | null {
  const ext = filename.toLowerCase().split('.').pop();
  if (mimeType === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (mimeType === 'text/markdown' || ext === 'md' || ext === 'markdown') return 'markdown';
  if (mimeType === 'text/plain' || ext === 'txt') return 'text';
  return null;
}

/**
 * The whole request path of an upload: store the file, record the document as `pending`,
 * enqueue the job. Nothing is parsed here; the worker does that, so this returns in
 * milliseconds and an answer stream is never waiting behind a PDF.
 */
export async function acceptUpload(
  userId: string,
  spaceId: string,
  file: { originalname: string; mimetype: string; buffer: Buffer }
): Promise<{ docId: string } | null> {
  const d = await db();
  const docId = newId('doc');
  const files = await bucket();
  const upload = files.openUploadStream(file.originalname, {
    metadata: { docId, spaceId, userId, mimeType: file.mimetype }
  });
  const now = new Date();
  const documents = d.collection<DocumentDoc>(COLLECTIONS.documents);

  // The 202 has a 300 ms budget, so the independent writes overlap: the Space check, the
  // GridFS write and the document row go together (the file id is known before the write
  // finishes). The job goes last, so the worker can never claim it before both exist.
  const [space] = await Promise.all([
    findSpace(userId, spaceId),
    new Promise<void>((resolve, reject) => {
      Readable.from(file.buffer).pipe(upload).on('finish', () => resolve()).on('error', reject);
    }),
    documents.insertOne({
      _id: docId,
      spaceId,
      userId,
      title: file.originalname,
      mimeType: file.mimetype,
      bytes: file.buffer.length,
      status: 'pending',
      pct: 0,
      fileId: upload.id.toString(),
      createdAt: now
    })
  ]);
  if (!space) {
    // Not their Space: undo both writes so nothing is left behind, and report not found.
    await Promise.all([documents.deleteOne({ _id: docId }), files.delete(upload.id)]);
    return null;
  }
  await d.collection<JobDoc>(COLLECTIONS.jobs).insertOne({
    _id: randomUUID(),
    kind: 'index_document',
    status: 'pending',
    payload: { docId },
    userId,
    attempts: 0,
    createdAt: now
  });
  return { docId };
}

export async function listDocuments(spaceId: string): Promise<ListDocumentsResponse> {
  const rows = await (await db())
    .collection<DocumentDoc>(COLLECTIONS.documents)
    .find({ spaceId })
    .sort({ createdAt: 1 })
    .toArray();
  return ListDocumentsResponse.parse({
    documents: rows.map((r) => ({
      docId: r._id,
      title: r.title,
      status: r.status,
      pct: r.pct,
      ...(r.pages ? { pages: r.pages } : {}),
      ...(r.chunks !== undefined ? { chunks: r.chunks } : {}),
      ...(r.error ? { error: r.error } : {})
    }))
  });
}
