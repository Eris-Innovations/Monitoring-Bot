import mongoose from 'mongoose';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';

mongoose.set('strictQuery', true);

let connectingPromise = null;

export async function connectDatabase() {
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }
  if (connectingPromise) {
    return connectingPromise;
  }

  connectingPromise = mongoose
    .connect(config.mongo.uri, {
      dbName: config.mongo.dbName,
      serverSelectionTimeoutMS: 10_000,
      maxPoolSize: 10,
    })
    .then((m) => {
      logger.info(`MongoDB connected: db="${config.mongo.dbName}"`);
      return m.connection;
    })
    .catch((error) => {
      connectingPromise = null;
      throw error;
    });

  mongoose.connection.on('disconnected', () => {
    logger.warn('MongoDB disconnected.');
  });
  mongoose.connection.on('reconnected', () => {
    logger.info('MongoDB reconnected.');
  });
  mongoose.connection.on('error', (error) => {
    logger.error('MongoDB connection error', error);
  });

  return connectingPromise;
}

export async function disconnectDatabase() {
  if (mongoose.connection.readyState === 0) return;
  await mongoose.disconnect();
  connectingPromise = null;
  logger.info('MongoDB disconnected (clean shutdown).');
}

export { mongoose };
