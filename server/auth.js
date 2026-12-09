/**
 * User registration / login.
 * Passwords are never stored in plain text: we store scrypt(password, salt).
 * A successful login returns a random session token that the client sends
 * with every request (REST/SSE) or in the MCP AUTH frame.
 */
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,20}$/;

export class AuthError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class AuthService {
  constructor(repo) {
    this.repo = repo;
  }

  hash(password, salt) {
    return scryptSync(password, salt, 32).toString('hex');
  }

  register(username, displayName, password) {
    username = String(username ?? '').trim();
    displayName = String(displayName ?? '').trim() || username;
    password = String(password ?? '');
    if (!USERNAME_RE.test(username)) throw new AuthError(400, 'Username must be 3-20 letters, digits, _ . or -');
    if (password.length < 4) throw new AuthError(400, 'Password must be at least 4 characters');
    if (displayName.length > 40) throw new AuthError(400, 'Display name is too long');
    if (this.repo.findUserByName(username)) throw new AuthError(409, 'Username already taken');

    const salt = randomBytes(16).toString('hex');
    const id = this.repo.createUser(username, displayName, this.hash(password, salt), salt);
    return this.issueSession(id);
  }

  login(username, password) {
    const user = this.repo.findUserByName(String(username ?? '').trim());
    if (!user) throw new AuthError(401, 'Wrong username or password');
    const expected = Buffer.from(user.pass_hash, 'hex');
    const actual = Buffer.from(this.hash(String(password ?? ''), user.salt), 'hex');
    // constant-time comparison so response timing does not leak the hash
    if (!timingSafeEqual(expected, actual)) throw new AuthError(401, 'Wrong username or password');
    return this.issueSession(user.id);
  }

  issueSession(userId) {
    const token = randomBytes(24).toString('base64url');
    this.repo.createSession(token, userId);
    return { token, user: this.publicUser(this.repo.findUserById(userId)) };
  }

  /** Returns {id, username, displayName} for a valid token, otherwise null. */
  verify(token) {
    if (!token) return null;
    const row = this.repo.findUserByToken(String(token));
    return row ? this.publicUser(row) : null;
  }

  logout(token) {
    this.repo.deleteSession(String(token));
  }

  publicUser(row) {
    return { id: row.id, username: row.username, displayName: row.display_name };
  }
}
