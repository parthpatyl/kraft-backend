import express from 'express';
import multer from 'multer';
import path from 'path';
import crypto from 'crypto';
import ImageKit, { toFile } from '@imagekit/nodejs';

const router = express.Router();

// Memory storage only: never write uploaded images to ephemeral local disk or PostgreSQL
const storage = multer.memoryStorage();

// File filter: accept standard web image formats (including WebP & AVIF; reject SVG/arbitrary files)
const fileFilter = (req, file, cb) => {
  const allowedMimeTypes = [
    'image/jpeg',
    'image/png',
    'image/gif',
    'image/webp',
    'image/avif',
  ];
  const ext = path.extname(file.originalname).toLowerCase();
  const allowedExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif'];

  if (allowedMimeTypes.includes(file.mimetype) && allowedExtensions.includes(ext)) {
    cb(null, true);
  } else {
    cb(
      new Error('Only JPEG, PNG, GIF, WEBP, and AVIF image files are allowed! SVG or arbitrary files are rejected.'),
      false
    );
  }
};

const upload = multer({
  storage,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB
  },
  fileFilter,
});

export function getImageKitConfig() {
  const publicKey = process.env.IMAGEKIT_PUBLIC_KEY?.trim();
  const privateKey = process.env.IMAGEKIT_PRIVATE_KEY?.trim();
  const urlEndpoint = process.env.IMAGEKIT_URL_ENDPOINT?.trim();

  if (!publicKey || !privateKey || !urlEndpoint) {
    return null;
  }

  return { publicKey, privateKey, urlEndpoint };
}

export function sanitizeFolder(rawFolder) {
  if (!rawFolder || typeof rawFolder !== 'string') return 'uploads';
  const cleaned = rawFolder
    .replace(/\.\./g, '')
    .replace(/[^a-zA-Z0-9/_-]/g, '')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '');
  return cleaned || 'uploads';
}

router.post('/', (req, res) => {
  const config = getImageKitConfig();
  if (!config) {
    return res.status(503).json({
      error: 'ImageKit is not configured. Set IMAGEKIT_PUBLIC_KEY, IMAGEKIT_PRIVATE_KEY, and IMAGEKIT_URL_ENDPOINT.',
    });
  }

  upload.single('image')(req, res, async function (err) {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'File size exceeds the 5MB limit!' });
      }
      return res.status(400).json({ error: err.message });
    } else if (err) {
      return res.status(400).json({ error: err.message });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'Please upload an image!' });
    }

    try {
      const client = new ImageKit({ privateKey: config.privateKey });
      const cleanBase = path.basename(req.file.originalname, path.extname(req.file.originalname))
        .replace(/[^a-zA-Z0-9_-]/g, '-')
        .slice(0, 48) || 'image';
      const ext = path.extname(req.file.originalname).toLowerCase() || '.webp';
      const uniqueName = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${cleanBase}${ext}`;
      const subFolder = sanitizeFolder(req.query?.folder || req.body?.folder);
      const folder = `/kraft-your-trip/${subFolder}`;

      const uploadable = await toFile(req.file.buffer, uniqueName, {
        type: req.file.mimetype,
      });

      const result = await client.files.upload({
        file: uploadable,
        fileName: uniqueName,
        folder,
        useUniqueFileName: true,
      });

      if (!result?.url) {
        return res.status(502).json({ error: 'ImageKit upload succeeded without returning a CDN URL' });
      }

      return res.json({
        imageUrl: result.url,
        fullUrl: result.url,
        fileId: result.fileId,
        filePath: result.filePath,
      });
    } catch (uploadErr) {
      console.error('[Upload] ImageKit upload failed:', uploadErr.message);
      return res.status(502).json({
        error: `ImageKit upload failed: ${uploadErr.message}`,
      });
    }
  });
});

export default router;
