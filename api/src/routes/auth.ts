import { compare, hash, hashSync } from 'bcrypt';
import { Router } from 'express';
import { ObjectId, type Db } from 'mongodb';
import { z } from 'zod';
import { signToken } from '../auth';
import { collections } from '../db';
import { HttpError, isDuplicateKey } from '../http';

const BCRYPT_COST = 10;

const Email = z.email().max(254).transform((e) => e.toLowerCase());
// bcrypt ignores everything past 72 bytes.
const Register = z.object({ email: Email, password: z.string().min(8).max(72) });
const Login = z.object({ email: Email, password: z.string().min(1).max(72) });

export function authRoutes(db: Db, secret: string): Router {
  const { users } = collections(db);
  const router = Router();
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
    res.json({ token: signToken(user._id, secret), user: { id: user._id, email } });
  });

  return router;
}
