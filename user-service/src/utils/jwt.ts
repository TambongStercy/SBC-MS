import jwt, { SignOptions, Secret } from 'jsonwebtoken';
import config from '../config';

export const signToken = (payload: object): string => {
    // An account stored without a role (older accounts, read with .lean()) is a member: a token
    // without one is refused by every service (member-session.service sessionRole).
    const p = payload as { role?: unknown };
    const signed = typeof p.role === 'string' && p.role ? payload : { ...payload, role: 'user' };
    return jwt.sign(
        signed,
        config.jwt.secret,
        {
            expiresIn: config.jwt.expiresIn,
        } as SignOptions
    );
};

export const verifyToken = (token: string): string | object => {
    try {
        return jwt.verify(token, config.jwt.secret);
    } catch (error) {
        // Handle specific errors like TokenExpiredError, JsonWebTokenError if needed
        throw new Error('Invalid or expired token');
    }
}; 