import pino from 'pino';

export const logger = pino({ name: 'invest-service', level: process.env.LOG_LEVEL || 'info', base: { service: 'invest-service' } });
export const childLogger = (component: string) => logger.child({ component });
