import { Router } from 'express';
import validateEnquiry, { validateEnquiryUpdate } from '../middlewares/enquiryValidation.js';
import requireAuth from '../../middleware/requireAuth.js';
import { requirePermission } from '../../middleware/requireRole.js';
import { publicFormLimiter } from '../../middleware/rateLimiter.js';
import {
  submitEnquiry,
  getEnquiryStatus,
  getEnquiryById,
  listEnquiries,
  updateEnquiryStatus,
  updateEnquiry,
  convertToBooking,
  deleteEnquiry,
} from '../controllers/enquiryController.js';

const router = Router();

router.get('/status', getEnquiryStatus);
router.post('/submit', publicFormLimiter, validateEnquiry, submitEnquiry);
router.get('/', requireAuth, listEnquiries);
router.put('/:id/status', requireAuth, updateEnquiryStatus);
router.patch('/:id', requirePermission('write:bookings'), validateEnquiryUpdate, updateEnquiry);
router.post('/:id/convert-to-booking', requireAuth, convertToBooking);
router.delete('/:id', requirePermission('delete:bookings'), deleteEnquiry);
router.get('/:id', publicFormLimiter, getEnquiryById);

export default router;
