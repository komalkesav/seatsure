import { compare, hash, hashSync } from 'bcrypt';
import { Router, type Response } from 'express';
import { ObjectId, type Db } from 'mongodb';
import { z } from 'zod';
import { currentUser, requireAuth, signToken } from '../auth';
import { collections } from '../db';
import { HttpError, isDuplicateKey } from '../http';
import { codeHash, newCode, OTP_SECONDS, OTP_TRIES, sameHash, type OtpSender } from '../otp';
import { rateLimit, type Limits } from '../ratelimit';

const BCRYPT_COST = 10;

const Email = z.email().max(254).transform((e) => e.toLowerCase());
// bcrypt ignores everything past 72 bytes.
const Register = z.object({ email: Email, password: z.string().min(8).max(72) });
const Login = z.object({ email: Email, password: z.string().min(1).max(72) });
const Verify = z.object({ code: z.string().regex(/^\d{6}$/, 'six digits') });

export interface AuthDeps {
  db: Db;
  secret: string;
  limits: Limits;
  sender: OtpSender;
}

export function authRoutes({ db, secret, limits, sender }: AuthDeps): Router {
  const { users } = collections(db);
  const router = Router();
  const auth = requireAuth(secret);
  const byUser = (_req: unknown, res: Response) => currentUser(res).toHexString();
  // Checked against when the email is unknown, so a wrong email takes as long
  // as a wrong password and the timing does not reveal who has an account.
  const dummyHash = hashSync('no account has this password', BCRYPT_COST);

  router.post('/register', async (req, res) => {
    const { email, password } = Register.parse(req.body);
    const user = { _id: new ObjectId(), email, passwordHash: await hash(password, BCRYPT_COST), createdAt: new Date() };
    try {
      await users.insertOne(user);
    } catch (err) {
      if (isDuplicateKey(err)) throw new HttpError(409, 'email_taken');
      throw err;
    }
    res.status(201).json({ token: signToken(user._id, secret), user: { id: user._id, email } });
  });

  router.post('/login', async (req, res) => {
    const { email, password } = Login.parse(req.body);
    const user = await users.findOne({ email });
    const ok = await compare(password, user?.passwordHash ?? dummyHash);
    if (!user || !ok) throw new HttpError(401, 'wrong_email_or_password');
    res.json({ token: signToken(user._id, secret, user.emailVerifiedAt !== undefined), user: { id: user._id, email } });
  });

  // Email verification (stage 5b): a code must be confirmed before the user may
  // join a queue. A new code replaces the earlier one and its tries, so a user
  // has at most one code at a time.
  router.post('/otp', auth, rateLimit(limits, 'otpSend', byUser, 'open'), async (_req, res) => {
    const userId = currentUser(res);
    const user = await users.findOne({ _id: userId }, { projection: { email: 1, emailVerifiedAt: 1 } });
    if (!user) throw new HttpError(401, 'unauthorized');
    if (user.emailVerifiedAt) throw new HttpError(409, 'already_verified');

    const code = newCode();
    const otp = { hash: codeHash(secret, userId, code), expiresAt: new Date(Date.now() + OTP_SECONDS * 1000), tries: 0 };
    await users.updateOne({ _id: userId }, { $set: { otp } });
    await sender.send(user.email, code);
    res.status(202).json({ expiresInSeconds: OTP_SECONDS, demo: sender.demo });
  });

  router.post('/otp/verify', auth, async (req, res) => {
    const { code } = Verify.parse(req.body);
    const userId = currentUser(res);
    // A try is taken before the code is compared, in one atomic update, so
    // guesses sent at once cannot get more than OTP_TRIES between them.
    const user = await users.findOneAndUpdate(
      { _id: userId, 'otp.tries': { $lt: OTP_TRIES }, 'otp.expiresAt': { $gt: new Date() } },
      { $inc: { 'otp.tries': 1 } },
      { returnDocument: 'after', projection: { otp: 1 } },
    );
    // None asked for, run out, tries used up, or already used: ask for a new one.
    if (!user?.otp) throw new HttpError(400, 'no_valid_code');
    if (!sameHash(user.otp.hash, codeHash(secret, userId, code))) {
      res.status(400).json({ error: 'wrong_code', triesLeft: OTP_TRIES - user.otp.tries });
      return;
    }
    // The code is removed with the same write, so it works once.
    await users.updateOne({ _id: userId }, { $set: { emailVerifiedAt: new Date() }, $unset: { otp: '' } });
    res.json({ token: signToken(userId, secret, true) });
  });

  return router;
}
