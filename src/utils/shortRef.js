import crypto from 'crypto';

/**
 * Generates a short, human-readable, uppercase alphanumeric reference alias.
 * Example: generateShortRef('BK') -> 'BK-8F3A2C'
 */
export function generateShortRef(prefix = 'BK', bytes = 3) {
  const cleanPrefix = String(prefix || 'BK').trim().toUpperCase();
  const code = crypto.randomBytes(bytes).toString('hex').toUpperCase();
  return `${cleanPrefix}-${code}`;
}

/**
 * Returns the shortest displayable reference for any record.
 */
export function formatDisplayRef(id, shortRef) {
  if (shortRef && typeof shortRef === 'string' && shortRef.trim()) {
    return shortRef.trim();
  }
  if (!id || typeof id !== 'string') return '';
  // Fallback for legacy UUID-based IDs (e.g. BK-97111dd3-c7cb-... -> BK-97111DD3)
  const uuidMatch = id.match(/^([A-Z]+)-([0-9a-f]{6,8})-[0-9a-f]{4}-/i);
  if (uuidMatch) {
    return `${uuidMatch[1].toUpperCase()}-${uuidMatch[2].toUpperCase()}`;
  }
  // Fallback for legacy timestamped ENQ IDs (e.g. ENQ-MY1ZQG95-C4372D -> ENQ-C4372D)
  const legacyEnqMatch = id.match(/^ENQ-[A-Z0-9]+-([A-Z0-9]{6})$/i);
  if (legacyEnqMatch) {
    return `ENQ-${legacyEnqMatch[1].toUpperCase()}`;
  }
  return id;
}
