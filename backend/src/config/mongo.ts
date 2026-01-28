import mongoose from 'mongoose';
import logger from '../utils/logger';

export const connectMongo = async () => {
    try {
        const uri = process.env.MONGO_URI || 'mongodb://localhost:27017/splitpay';
        await mongoose.connect(uri);
        logger.info('✅ MongoDB connected');
    } catch (error) {
        logger.error('❌ MongoDB connection error:', error);
        process.exit(1);
    }
};
