const DEFAULT_SERVER_PORT = 8022;

/**
 * This server's listening port: `PORT`, which server.ts sets once it listens, else 8022. The port file under the agents'
 * home is the agents' (hooks, the statusline script, the CLI): the server writes it after it sets `PORT`, so it never
 * reads it back (S5b2-2d).
 */
export const readServerPort = (): number => {
  if (process.env.PORT && /^\d{1,5}$/.test(process.env.PORT)) return Number(process.env.PORT);
  return DEFAULT_SERVER_PORT;
};
