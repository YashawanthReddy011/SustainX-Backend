import "./loadEnv";
import { Db, Document, MongoClient } from "mongodb";

let client: MongoClient | undefined;
let databasePromise: Promise<Db> | undefined;

export async function connectToMongoDB(): Promise<Db> {
  if (!databasePromise) {
    const uri = process.env.DATABASE_URL?.trim() ?? "";
    if (!uri) throw new Error("DATABASE_URL must be set before database access.");
    const connectionClient = new MongoClient(uri, { serverSelectionTimeoutMS: 8000, connectTimeoutMS: 8000 });
    client = connectionClient;
    const pending = connectionClient.connect().then(async (connectedClient) => {
      const databaseName = process.env.MONGODB_DATABASE;
      const database = databaseName ? connectedClient.db(databaseName) : connectedClient.db(databaseNameFromUri(uri));
      await database.command({ ping: 1 });
      return database;
    });
    let timeoutHandle: NodeJS.Timeout | undefined;
    const connectionTimeout = new Promise<never>((_resolve, reject) => {
      timeoutHandle = setTimeout(() => reject(Object.assign(new Error("MongoDB connection timed out."), { code: "DB_CONNECT_TIMEOUT" })), 15000);
    });
    let retryable: Promise<Db>;
    retryable = Promise.race([pending, connectionTimeout]).catch(async (error) => {
      if (databasePromise === retryable) databasePromise = undefined;
      if (client === connectionClient) {
        client = undefined;
        await connectionClient.close().catch(() => undefined);
      }
      throw error;
    }).finally(() => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    });
    databasePromise = retryable;
  }

  return databasePromise;
}

function databaseNameFromUri(connectionString: string): string {
  try {
    const name = new URL(connectionString).pathname.replace(/^\/+/, "").split("/")[0];
    if (!name) return "sustainx";
    return name;
  } catch {
    return "sustainx";
  }
}

export async function getMongoClient(): Promise<MongoClient> {
  await connectToMongoDB();
  if (!client) throw new Error("MongoDB client is unavailable.");
  return client;
}

export async function getCollection<T extends Document = any>(
  name: string
) {
  const database = await connectToMongoDB();
  return database.collection<T>(name);
}

export async function closeMongoDB(): Promise<void> {
  if (client) {
    await client.close();
    client = undefined;
  }
  databasePromise = undefined;
}

export function toApiDocument<T extends Document>(document: T) {
  const { _id, ...fields } = document;
  return { id: _id, ...fields };
}
