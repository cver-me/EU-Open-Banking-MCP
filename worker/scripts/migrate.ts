// Applies D1 migrations to the deployment's database (deployment.ts), as `bun run deploy` does before the Worker.
import { spawnSync } from "node:child_process";
import { deployment } from "../deployment.ts";

const migrate = spawnSync("cf", ["d1", "migrations", "apply", deployment.databaseId, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(migrate.status ?? 1);
