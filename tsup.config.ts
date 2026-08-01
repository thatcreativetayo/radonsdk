import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "adapters/memory": "src/adapters/memory.ts",
    "adapters/mongo": "src/adapters/mongo.ts",
    "adapters/postgres": "src/adapters/postgres.ts",
    "adapters/mysql": "src/adapters/mysql.ts",
    "adapters/prisma": "src/adapters/prisma.ts",
    "adapters/supabase": "src/adapters/supabase.ts",
    "adapters/firebase": "src/adapters/firebase.ts",
    "adapters/sqlite": "src/adapters/sqlite.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  treeshake: true,
  splitting: false,
  // DB drivers are optional peer deps — never bundle them.
  external: [
    "mongoose",
    "pg",
    "mysql2",
    "@prisma/client",
    "@supabase/supabase-js",
    "firebase-admin",
    "firebase-admin/firestore",
    "better-sqlite3",
  ],
  outExtension({ format }) {
    return { js: format === "cjs" ? ".cjs" : ".js" };
  },
});
