import { NextFunction, Request, Response } from 'express';
import { z } from 'zod';

export const fail = (status: number, message: string): never => {
  throw Object.assign(new Error(message), { status });
};
export const route =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
export const uuid = (value: unknown) => z.string().uuid().parse(value);
