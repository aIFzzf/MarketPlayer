import winston from 'winston';
import { config } from '../config';

const logFormat = winston.format.combine(
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.errors({ stack: true }),
  winston.format.splat(),
  winston.format.json(),
);

const consoleFormat = winston.format.combine(
  winston.format.colorize(),
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.printf(({ timestamp, level, message, ...meta }) => {
    let msg = `${timestamp} [${level}]: ${message}`;
    if (Object.keys(meta).length > 0) {
      try {
        const seen = new WeakSet();
        msg += ` ${JSON.stringify(meta, (_k, v) => {
          if (typeof v === 'object' && v !== null) {
            if (seen.has(v)) return '[Circular]';
            seen.add(v);
          }
          return v;
        })}`;
      } catch {
        msg += ' [unserializable meta]';
      }
    }
    return msg;
  }),
);

// 限制单日志文件 <= 20MB 且最多保留 7 份（<= 140MB 上限），同时去除非生产环境重复 Console 输出
const FILE_ROTATION_OPTIONS = {
  maxsize: 20 * 1024 * 1024,
  maxFiles: 7,
  tailable: true,
};

export const logger = winston.createLogger({
  level: config.LOG_LEVEL,
  format: logFormat,
  transports: [
    new winston.transports.Console({
      format: consoleFormat,
    }),
    new winston.transports.File({
      filename: 'logs/error.log',
      level: 'error',
      ...FILE_ROTATION_OPTIONS,
    }),
    new winston.transports.File({
      filename: 'logs/combined.log',
      ...FILE_ROTATION_OPTIONS,
    }),
  ],
});
