import dotenv from "dotenv";
import path from "node:path";

// Resolve the backend's .env beside its source/build tree, independent of the
// process working directory. Existing process variables keep precedence.
dotenv.config({ path: path.resolve(__dirname, "../../.env") });
