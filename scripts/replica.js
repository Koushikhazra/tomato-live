import { existsSync } from 'node:fs';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';

// This always creates a separate ephemeral replica set with its own dbPath and port.
export async function replica() {
  const installed = [
    'C:/Program Files/MongoDB/Server/8.0/bin/mongod.exe', '/usr/bin/mongod', '/opt/homebrew/bin/mongod',
  ].find(existsSync);
  return MongoMemoryReplSet.create({
    binary: { systemBinary: process.env.MONGOMS_SYSTEM_BINARY || installed },
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
}
