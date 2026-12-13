// Vercel entry: the whole Mobers app (website, worker app, APIs, Stripe webhook) as one function.
import { createVaaniServer } from '../src/vaani/server.js';

const { app } = createVaaniServer();
export default app;
