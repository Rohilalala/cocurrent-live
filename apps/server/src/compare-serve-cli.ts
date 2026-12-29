import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { createCompareService } from "./compare-service.js";

/**
 * The compare service, a process of its own beside the web server:
 *
 *   COCURRENT_COMPARE_SOCKET=/run/cocurrent/compare.sock node apps/server/dist/compare-serve-cli.js
 *
 * It needs git and nothing else: no database, network, repository, saved files or Docker.
 */
export async function main(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const socket = env["COCURRENT_COMPARE_SOCKET"] ?? "";
  if (!isAbsolute(socket)) {
    process.stderr.write("COCURRENT_COMPARE_SOCKET must be an absolute path\n");
    return 2;
  }
  const service = createCompareService();
  const shutdown = () => {
    service.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await service.listen(socket);
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then((code) => {
      if (code !== 0) process.exit(code);
    })
    .catch(() => {
      process.stderr.write("the compare service failed to start\n");
      process.exit(1);
    });
}
