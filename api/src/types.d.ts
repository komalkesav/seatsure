import type { ObjectId } from 'mongodb';

declare global {
  namespace Express {
    interface Locals {
      userId?: ObjectId;
      journeyId?: ObjectId;
    }
  }
}

export {};
