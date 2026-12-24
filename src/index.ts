// Vercel entry. Vercel only recognises this file as the app because it imports
// "express" itself, so keep that import. Use src/local.ts to run a server.
import express from "express";
import { createRuntime } from "./runtime.ts";

const app: express.Express = createRuntime().app;

export default app;
