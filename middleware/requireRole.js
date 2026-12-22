import requireAuth from './requireAuth.js';
import { roleHas } from './permissions.js';

export function requirePermission(...permissions) {
  return (req, res, next) => {
    requireAuth(req, res, (err) => {
      if (err) return next(err);
      if (permissions.length === 0) return next();
      const allowed = permissions.some((p) => roleHas(req.user?.role, p));
      if (!allowed) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }
      next();
    });
  };
}
