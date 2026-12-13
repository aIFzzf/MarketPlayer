import nodemailer from 'nodemailer';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { postNotification } from '../notification/channels/http';

let _transporter: nodemailer.Transporter | null = null;

function getTransporter(): nodemailer.Transporter {
  if (_transporter) return _transporter;
  if (!config.EMAIL_SMTP_HOST || !config.EMAIL_SMTP_USER) {
    throw new Error('Email SMTP not configured');
  }
  _transporter = nodemailer.createTransport({
    host: config.EMAIL_SMTP_HOST,
    port: config.EMAIL_SMTP_PORT,
    secure: config.EMAIL_SMTP_SECURE,
    auth: { user: config.EMAIL_SMTP_USER, pass: config.EMAIL_SMTP_PASS },
  });
  return _transporter;
}

export interface EmailPayload {
  to: string;
  subject: string;
  html: string;
}

export async function sendEmail(payload: EmailPayload): Promise<{ messageId: string } | null> {
  try {
    // Prefer Resend when explicitly configured. Do not retry through SMTP after
    // an ambiguous HTTP failure, which could deliver the same email twice.
    if (config.RESEND_API_KEY) {
      const data = await postNotification('https://api.resend.com/emails', {
        from: config.EMAIL_FROM || 'MarketPlayer <onboarding@resend.dev>',
        ...payload,
        to: [payload.to],
      }, {
        Authorization: `Bearer ${config.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      });
      if (typeof data.id !== 'string' || !data.id.trim()) {
        throw new Error('Resend returned no email ID');
      }
      logger.info(`Email sent to ${payload.to}: ${data.id}`);
      return { messageId: data.id };
    }
    const transporter = getTransporter();
    const info = await transporter.sendMail({
      from: config.EMAIL_FROM || config.EMAIL_SMTP_USER,
      ...payload,
    });
    logger.info(`Email sent to ${payload.to}: ${info.messageId}`);
    return { messageId: info.messageId };
  } catch (error) {
    // Axios errors contain request headers, including the API key.
    logger.error(`Email send failed to ${payload.to}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    return null;
  }
}

export function isEmailConfigured(): boolean {
  return !!(config.RESEND_API_KEY || (config.EMAIL_SMTP_HOST && config.EMAIL_SMTP_USER));
}
