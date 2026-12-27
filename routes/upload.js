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

const videoFileFilter = (req, file, cb) => {
  const allowedMimeTypes = ['video/mp4', 'video/webm'];
  const ext = path.extname(file.originalname).toLowerCase();
  const allowedExtensions = ['.mp4', '.webm'];

  if (allowedMimeTypes.includes(file.mimetype) && allowedExtensions.includes(ext)) {
    cb(null, true);
  } else {
    cb(new Error('Only MP4 and WebM video files are allowed!'), false);
  }
};

const videoUpload = multer({
  storage,
  limits: {
    fileSize: 50 * 1024 * 1024, // 50 MB
  },
  fileFilter: videoFileFilter,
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

async function uploadBufferToImageKit(req, file, config, defaultExt) {
  const client = new ImageKit({ privateKey: config.privateKey });
  const cleanBase = path.basename(file.originalname, path.extname(file.originalname))
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .slice(0, 48) || 'media';
  const ext = path.extname(file.originalname).toLowerCase() || defaultExt;
  const uniqueName = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${cleanBase}${ext}`;
  const subFolder = sanitizeFolder(req.query?.folder || req.body?.folder);
  const folder = `/kraft-your-trip/${subFolder}`;

  const uploadable = await toFile(file.buffer, uniqueName, {
    type: file.mimetype,
  });

  return client.files.upload({
    file: uploadable,
    fileName: uniqueName,
    folder,
    useUniqueFileName: true,
  });
}

function handleMediaUpload(multerMiddleware, { maxLabel, emptyError, defaultExt, includeVideoUrl = false }) {
  return (req, res) => {
    const config = getImageKitConfig();
    if (!config) {
      return res.status(503).json({
        error: 'ImageKit is not configured. Set IMAGEKIT_PUBLIC_KEY, IMAGEKIT_PRIVATE_KEY, and IMAGEKIT_URL_ENDPOINT.',
      });
    }

    multerMiddleware(req, res, async function (err) {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: `File size exceeds the ${maxLabel} limit!` });
        }
        return res.status(400).json({ error: err.message });
      } else if (err) {
        return res.status(400).json({ error: err.message });
      }

      if (!req.file) {
        return res.status(400).json({ error: emptyError });
      }

      try {
        const result = await uploadBufferToImageKit(req, req.file, config, defaultExt);
        if (!result?.url) {
          return res.status(502).json({ error: 'ImageKit upload succeeded without returning a CDN URL' });
        }

        return res.json({
          imageUrl: result.url,
          ...(includeVideoUrl ? { videoUrl: result.url } : {}),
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
  };
}

router.post('/', handleMediaUpload(upload.single('image'), {
  maxLabel: '5MB',
  emptyError: 'Please upload an image!',
  defaultExt: '.webp',
}));

router.post('/video', handleMediaUpload(videoUpload.single('video'), {
  maxLabel: '50MB',
  emptyError: 'Please upload a video!',
  defaultExt: '.mp4',
  includeVideoUrl: true,
}));

export default router;
