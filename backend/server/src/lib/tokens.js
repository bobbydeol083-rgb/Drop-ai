// Drop AI — user session tokens (JWT).
// Copyright by Dork Industry.
import jwt from 'jsonwebtoken';
import { config } from '../config.js';

const ISSUER = 'dropai-preset-library';

export function issueUserToken(user) {
  return jwt.sign(
    { sub: String(user._id), plan: user.plan },
    config.jwtSecret,
    { issuer: ISSUER, expiresIn: '30d' }
  );
}

export function verifyUserToken(token) {
  return jwt.verify(token, config.jwtSecret, { issuer: ISSUER });
}
