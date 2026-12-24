import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { createRuntime } from "./runtime.ts";

// Variables that are already set win over the file.
if (existsSync(".env")) loadEnvFile(".env");

const { app, port, host, close } = createRuntime();

const server = app.listen(port, host, (error?: Error) => {
  if (error) {
    const inUse = (error as NodeJS.ErrnoException).code === "EADDRINUSE";
    console.error(inUse ? `Port ${port} is already in use.` : "Server failed to start:", inUse ? "" : error);
    process.exit(1);
  }
  console.log(`kisa is running at http://localhost:${port}`);
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down...`);

  setTimeout(() => {
    console.error("Shutdown timed out.");
    process.exit(1);
  }, 5_000).unref();

  try {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    await close();
    process.exit(0);
  } catch (error) {
    console.error("Shutdown failed:", error);
    process.exit(1);
  }
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
