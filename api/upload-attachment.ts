import { put } from '@vercel/blob';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isAdminRequest } from './_lib/adminAuth.js';
import { commitBinaryFile } from './_lib/githubCommit.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

// Folders that admin uploads may be mirrored into (served from public/<folder>/).
const ALLOWED_FOLDERS = ['portfolio', 'team', 'finishes', 'testimonials'];

// Collect the raw request stream into a single Buffer.
async function readRequestBody(request: VercelRequest): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

// Leading bytes of the accepted file types. The check is "one of these", not
// "the one the name says": the admin uploader re-encodes photos to JPEG and
// keeps the original name, so a .png name can carry JPEG bytes.
const FILE_SIGNATURES: number[][] = [
  [0x25, 0x50, 0x44, 0x46], // %PDF
  [0x89, 0x50, 0x4e, 0x47], // PNG
  [0xff, 0xd8, 0xff], // JPEG
];

function isAcceptedFile(body: Buffer): boolean {
  return FILE_SIGNATURES.some((signature) => signature.every((byte, i) => body[i] === byte));
}

// Strip spaces / unsafe characters so the repo path stays clean.
function sanitizeFilename(name: string): string {
  const lastDot = name.lastIndexOf('.');
  const ext = lastDot > -1 ? name.slice(lastDot).toLowerCase() : '';
  const base = lastDot > -1 ? name.slice(0, lastDot) : name;
  const cleanBase = base
    .replace(/[^\w.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return `${cleanBase}${ext}`;
}

export default async function handler(
  request: VercelRequest,
  response: VercelResponse
) {
  // Only allow POST requests
  if (request.method !== 'POST') {
    return response.status(405).json({ error: 'Method not allowed' });
  }

  try {
    // Get filename from query params
    const { filename, folder } = request.query;

    if (!filename || typeof filename !== 'string') {
      return response.status(400).json({ error: 'Filename is required' });
    }

    // Validate file extension
    const allowedExtensions = ['.pdf', '.jpg', '.jpeg', '.png'];
    const fileExtension = filename.toLowerCase().substring(filename.lastIndexOf('.'));

    if (!allowedExtensions.includes(fileExtension)) {
      return response.status(400).json({
        error: `Invalid file type. Allowed types: ${allowedExtensions.join(', ')}`
      });
    }

    // Writing into the site's repo is an admin action: the folder option needs a
    // signed-in admin. Checked before the body is read or anything is stored.
    const wantsRepoFolder = typeof folder === 'string' && folder.length > 0;
    if (wantsRepoFolder) {
      if (!ALLOWED_FOLDERS.includes(folder)) {
        return response.status(400).json({ error: 'Unknown upload folder' });
      }
      if (!(await isAdminRequest(request))) {
        return response.status(401).json({ error: 'Unauthorized' });
      }
    }

    // Buffer the body once so we can both upload to Blob and (optionally) commit to the repo.
    const body = await readRequestBody(request);

    // The name says what the file claims to be; the first bytes say what it is.
    if (!isAcceptedFile(body)) {
      return response.status(400).json({
        error: `Invalid file type. Allowed types: ${allowedExtensions.join(', ')}`
      });
    }

    // Add timestamp to filename to avoid collisions
    const timestamp = Date.now();
    const uniqueFilename = `${timestamp}-${sanitizeFilename(filename)}`;

    // Always upload to Vercel Blob (durable storage / backup).
    const blob = await put(uniqueFilename, body, {
      access: 'public',
    });

    // If an admin folder is specified, also mirror the file into the repo so it's
    // version-controlled and served from public/<folder>/. The repo path becomes
    // the canonical image src; the Blob copy is a backup.
    const folderName = wantsRepoFolder ? folder : undefined;
    if (folderName) {
      try {
        const repoPath = `public/${folderName}/${uniqueFilename}`;
        await commitBinaryFile(repoPath, body, `Add ${folderName} image: ${uniqueFilename}`);

        return response.status(200).json({
          url: `/${folderName}/${uniqueFilename}`,
          blobUrl: blob.url,
          filename: uniqueFilename,
        });
      } catch (commitError) {
        // Repo mirror failed — fall back to the Blob URL so the upload still succeeds.
        console.error('Repo mirror failed, falling back to Blob URL:', commitError);
        return response.status(200).json({
          url: blob.url,
          blobUrl: blob.url,
          filename: uniqueFilename,
          warning: 'Image stored on Blob only; repo mirror failed.',
        });
      }
    }

    // No folder (public contact form uploads): Blob-only, unchanged behavior.
    return response.status(200).json({
      url: blob.url,
      filename: uniqueFilename,
    });
  } catch (error) {
    console.error('Upload error:', error);
    return response.status(500).json({ error: 'Failed to upload file' });
  }
}
