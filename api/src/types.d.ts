import type { ObjectId } from 'mongodb';

declare global {
  namespace Express {
    interface Locals {
      userId?: ObjectId;
      journeyId?: ObjectId;
      emailVerified?: boolean; // from the token (stage 5b)
    }
  }
}

export {};
