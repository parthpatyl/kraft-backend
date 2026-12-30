import Joi from 'joi';
import { validateEmail, validatePhone, validateName } from '../utils/validation.js';

const enquirySchema = Joi.object({
  name: Joi.string().trim().min(2).max(100).required()
    .messages({
      'string.min': 'Name must be at least 2 characters',
      'string.max': 'Name must not exceed 100 characters',
      'any.required': 'Name is required',
    }),
  email: Joi.string().trim().email().required()
    .messages({
      'string.email': 'Please provide a valid email address',
      'any.required': 'Email is required',
    }),
  phone: Joi.string().trim().pattern(/^\+?[1-9]\d{6,14}$/).required()
    .messages({
      'string.pattern.base': 'Phone must be a valid number with country code (e.g., +1234567890)',
      'any.required': 'Phone is required',
    }),
  destination: Joi.string().trim().min(2).max(200).required()
    .messages({
      'string.min': 'Destination must be at least 2 characters',
      'string.max': 'Destination must not exceed 200 characters',
      'any.required': 'Destination is required',
    }),
  travelDate: Joi.date().iso().required()
    .messages({
      'date.format': 'Travel date must be a valid ISO date (YYYY-MM-DD)',
      'any.required': 'Travel date is required',
    }),
  guests: Joi.number().integer().min(1).max(50).default(1)
    .messages({
      'number.min': 'At least 1 guest is required',
      'number.max': 'Maximum 50 guests allowed',
    }),
  adults: Joi.number().integer().min(0).max(50).optional()
    .messages({
      'number.min': 'Adults cannot be negative',
      'number.max': 'Maximum 50 adults allowed',
    }),
  children: Joi.number().integer().min(0).max(50).optional()
    .messages({
      'number.min': 'Children cannot be negative',
      'number.max': 'Maximum 50 children allowed',
    }),
  childAges: Joi.array().items(Joi.number().integer().min(0).max(17)).max(50).optional(),
  notes: Joi.string().trim().max(2000).allow('', null).default('')
    .messages({
      'string.max': 'Notes must not exceed 2000 characters',
    }),
  preferences: Joi.object({
    accommodations: Joi.string().trim().max(100).allow('', null).optional(),
    dietary: Joi.string().allow('').optional(),
    activities: Joi.array().items(Joi.string()).optional(),
    leadSource: Joi.string().max(100).allow('', null).optional(),
    referralName: Joi.string().max(255).allow('', null).optional(),
  }).unknown(true).optional(),
  leadSource: Joi.string().max(100).allow('', null).optional(),
  referralName: Joi.string().max(255).allow('', null).optional(),
}).options({ stripUnknown: true });

export default function validateEnquiry(req, res, next) {
  const normalizedBody = (req.body && typeof req.body === 'object' && !Array.isArray(req.body))
    ? {
        ...req.body,
        ...(typeof req.body.phone === 'string'
          ? { phone: req.body.phone.replace(/[\s()-]/g, '') }
          : {}),
      }
    : req.body;

  const { error, value } = enquirySchema.validate(normalizedBody, { abortEarly: false });

  if (error) {
    const details = error.details.map((d) => ({
      field: d.path.join('.'),
      message: d.message,
    }));
    return res.status(400).json({
      status: 'error',
      message: 'Validation failed',
      errors: details,
    });
  }

  // Deep Credential & Authenticity Verification
  const nameCheck = validateName(value.name);
  if (!nameCheck.isValid) {
    return res.status(400).json({
      status: 'error',
      message: 'Validation failed',
      errors: [{ field: 'name', message: nameCheck.error }],
    });
  }

  const emailCheck = validateEmail(value.email);
  if (!emailCheck.isValid) {
    return res.status(400).json({
      status: 'error',
      message: 'Validation failed',
      errors: [{ field: 'email', message: emailCheck.error }],
    });
  }

  const phoneCheck = validatePhone(value.phone);
  if (!phoneCheck.isValid) {
    return res.status(400).json({
      status: 'error',
      message: 'Validation failed',
      errors: [{ field: 'phone', message: phoneCheck.error }],
    });
  }

  if (value.adults !== undefined || value.children !== undefined) {
    const resolvedAdults = value.adults !== undefined ? value.adults : 1;
    const resolvedChildren = value.children !== undefined ? value.children : 0;
    const totalGuests = resolvedAdults + resolvedChildren;
    if (totalGuests < 1) {
      return res.status(400).json({
        status: 'error',
        message: 'Validation failed',
        errors: [{ field: 'adults', message: 'At least 1 guest (adults + children) is required' }],
      });
    }
    if (totalGuests > 50) {
      return res.status(400).json({
        status: 'error',
        message: 'Validation failed',
        errors: [{ field: 'guests', message: 'Maximum 50 guests allowed' }],
      });
    }
    value.adults = resolvedAdults;
    value.children = resolvedChildren;
    value.guests = totalGuests;
  } else {
    value.adults = value.guests || 1;
    value.children = 0;
  }

  req.validatedBody = value;
  next();
}

const VALID_ENQUIRY_STATUSES = ['logged', 'contacted', 'reviewing', 'proposing', 'follow_up', 'finalized', 'converted', 'lost'];

const enquiryUpdateSchema = Joi.object({
  name: Joi.string().trim().min(2).max(100).messages({
    'string.min': 'Name must be at least 2 characters',
    'string.max': 'Name must not exceed 100 characters',
  }),
  email: Joi.string().trim().email().messages({
    'string.email': 'Please provide a valid email address',
  }),
  phone: Joi.string().trim().pattern(/^\+?[1-9]\d{6,14}$/).messages({
    'string.pattern.base': 'Phone must be a valid number with country code (e.g., +1234567890)',
  }),
  destination: Joi.string().trim().min(2).max(200).messages({
    'string.min': 'Destination must be at least 2 characters',
    'string.max': 'Destination must not exceed 200 characters',
  }),
  travelDate: Joi.alternatives().try(Joi.date().iso(), Joi.valid(null, '')).messages({
    'alternatives.match': 'Travel date must be a valid ISO date (YYYY-MM-DD) or empty',
  }),
  guests: Joi.number().integer().min(1).max(50).messages({
    'number.min': 'At least 1 guest is required',
    'number.max': 'Maximum 50 guests allowed',
  }),
  adults: Joi.number().integer().min(0).max(50).messages({
    'number.min': 'Adults cannot be negative',
    'number.max': 'Maximum 50 adults allowed',
  }),
  children: Joi.number().integer().min(0).max(50).messages({
    'number.min': 'Children cannot be negative',
    'number.max': 'Maximum 50 children allowed',
  }),
  childAges: Joi.array().items(Joi.number().integer().min(0).max(17)).max(50),
  notes: Joi.string().trim().max(2000).allow('', null).messages({
    'string.max': 'Notes must not exceed 2000 characters',
  }),
  preferences: Joi.object({
    accommodations: Joi.string().trim().max(100).allow('', null).optional(),
    dietary: Joi.string().allow('', null).optional(),
    activities: Joi.array().items(Joi.string()).optional(),
    leadSource: Joi.string().max(100).allow('', null).optional(),
    referralName: Joi.string().max(255).allow('', null).optional(),
  }).unknown(true).allow(null),
  leadSource: Joi.string().max(100).allow('', null),
  referralName: Joi.string().max(255).allow('', null),
  status: Joi.string().valid(...VALID_ENQUIRY_STATUSES).messages({
    'any.only': `Invalid status. Must be one of: ${VALID_ENQUIRY_STATUSES.join(', ')}`,
  }),
}).min(1).options({ stripUnknown: true });

export function validateEnquiryUpdate(req, res, next) {
  const normalizedBody = (req.body && typeof req.body === 'object' && !Array.isArray(req.body))
    ? {
        ...req.body,
        ...(typeof req.body.phone === 'string'
          ? { phone: req.body.phone.replace(/[\s()-]/g, '') }
          : {}),
      }
    : req.body;

  const { error, value } = enquiryUpdateSchema.validate(normalizedBody, { abortEarly: false });

  if (error) {
    const details = error.details.map((d) => ({
      field: d.path.join('.'),
      message: d.message,
    }));
    return res.status(400).json({
      status: 'error',
      message: 'Validation failed',
      errors: details,
    });
  }

  if (value.name !== undefined) {
    const nameCheck = validateName(value.name);
    if (!nameCheck.isValid) {
      return res.status(400).json({
        status: 'error',
        message: 'Validation failed',
        errors: [{ field: 'name', message: nameCheck.error }],
      });
    }
  }

  if (value.email !== undefined) {
    const emailCheck = validateEmail(value.email);
    if (!emailCheck.isValid) {
      return res.status(400).json({
        status: 'error',
        message: 'Validation failed',
        errors: [{ field: 'email', message: emailCheck.error }],
      });
    }
  }

  if (value.phone !== undefined) {
    const phoneCheck = validatePhone(value.phone);
    if (!phoneCheck.isValid) {
      return res.status(400).json({
        status: 'error',
        message: 'Validation failed',
        errors: [{ field: 'phone', message: phoneCheck.error }],
      });
    }
  }

  if (value.travelDate === '') {
    value.travelDate = null;
  }

  req.validatedBody = value;
  next();
}
