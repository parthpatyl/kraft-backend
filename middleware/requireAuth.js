import jwt from 'jsonwebtoken';
import { query } from '../db/index.js';

export default async function requireAuth(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const token = header.slice(7);

  const secret = process.env.JWT_SECRET;
  if (!secret) {
    return res.status(500).json({ error: 'JWT Secret is not configured on the server' });
  }

  let decoded;
  try {
    decoded = jwt.verify(token, secret);
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }

  // Session-backed tokens carry a session ID (`sid`) and are validated against Neon DB
  if (decoded.sid) {
    try {
      const result = await query(
        `SELECT s.id AS session_id, s.revoked_at, s.expires_at,
                u.id, u.name, u.email, u.role, u.avatar_url, u.is_active, u.status
         FROM user_sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.id = $1`,
        [decoded.sid]
      );

      const row = result?.rows?.[0];
      if (!row || row.revoked_at || new Date(row.expires_at) <= new Date()) {
        return res.status(401).json({ error: 'Session expired or revoked. Please sign in again.' });
      }
      if (row.is_active === false || row.status === 'suspended') {
        return res.status(403).json({ error: 'Your account has been suspended. Please contact an administrator.' });
      }

      req.sessionId = row.session_id;
      req.user = {
        id: row.id,
        name: row.name,
        email: row.email,
        role: row.role,
        avatar_url: row.avatar_url,
        status: row.status,
      };
      return next();
    } catch (err) {
      return next(err);
    }
  }

  // Legacy stateless JWT support (existing unit tests & short transition window)
  req.user = decoded;
  next();
}
